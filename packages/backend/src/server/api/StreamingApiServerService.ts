/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'events';
import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import * as WebSocket from 'ws';
import ms from 'ms';
import { DI } from '@/di-symbols.js';
import type { MiAccessToken } from '@/models/_.js';
import type { Config } from '@/config.js';
import { bindThis } from '@/decorators.js';
import type { MiLocalUser } from '@/models/User.js';
import { UserService } from '@/core/UserService.js';
import type Logger from '@/logger.js';
import { LoggerService } from '@/core/LoggerService.js';
import { getIpHash } from '@/misc/get-ip-hash.js';
import { resolveClientIp } from '@/misc/resolve-client-ip.js';
import { AuthenticateService, AuthenticationError } from './AuthenticateService.js';
import { RateLimiterService } from './RateLimiterService.js';
import MainStreamConnection, { ConnectionRequest } from './stream/Connection.js';
import { StreamingChannelFanout } from './stream/StreamingChannelFanout.js';
import type * as http from 'node:http';
import { ContextIdFactory, ModuleRef } from '@nestjs/core';

export const MAX_CONNECTIONS_PER_CLIENT = 32;

@Injectable()
export class StreamingApiServerService {
	#wss: WebSocket.WebSocketServer;
	#connections = new Map<WebSocket.WebSocket, number>();
	#connectionsByClient = new Map<string, Set<WebSocket.WebSocket>>();
	#cleanConnectionsIntervalId: NodeJS.Timeout | null = null;
	#activeUsers = new Map<MiLocalUser['id'], { connections: number; intervalId: NodeJS.Timeout; }>();
	private logger: Logger;

	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.redisForSub)
		private redisForSub: Redis.Redis,

		private moduleRef: ModuleRef,
		private authenticateService: AuthenticateService,
		private usersService: UserService,
		private rateLimiterService: RateLimiterService,
		private loggerService: LoggerService,
	) {
		this.logger = this.loggerService.getLogger('streaming', 'coral');
	}

	@bindThis
	public attach(server: http.Server): void {
		this.#wss = new WebSocket.WebSocketServer({
			noServer: true,
			maxPayload: 1024 * 1024, // 1MiB
			perMessageDeflate: false,
		});

		this.#wss.on('error', (error) => {
			this.logger.error('WebSocketServer error', { error });
		});

		this.#wss.on('wsClientError', (error, socket) => {
			this.logger.warn(`WebSocket client error: ${error.message}`);
			if (!socket.destroyed) {
				socket.destroy();
			}
		});

		server.on('upgrade', async (request, socket, head) => {
			if (request.url == null) {
				socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
				socket.destroy();
				return;
			}

			let q: URLSearchParams;
			try {
				q = new URL(request.url, 'http://localhost').searchParams;
			} catch {
				socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
				socket.destroy();
				return;
			}

			try {
				let user: MiLocalUser | null = null;
				let app: MiAccessToken | null = null;

				// https://datatracker.ietf.org/doc/html/rfc6750.html#section-2.1
				// Note that the standard WHATWG WebSocket API does not support setting any headers,
				// but non-browser apps may still be able to set it.
				const token = request.headers.authorization?.startsWith('Bearer ')
					? request.headers.authorization.slice(7)
					: q.get('i');

				try {
					[user, app] = await this.authenticateService.authenticate(token);

					if (app !== null && !app.permission.some(p => p === 'read:account')) {
						throw new AuthenticationError('Your app does not have necessary permissions to use websocket API.');
					}
				} catch (e) {
					if (e instanceof AuthenticationError) {
						socket.write([
							'HTTP/1.1 401 Unauthorized',
							'WWW-Authenticate: Bearer realm="Misskey", error="invalid_token", error_description="Failed to authenticate"',
						].join('\r\n') + '\r\n\r\n');
					} else {
						socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
					}
					socket.destroy();
					return;
				}

				if (user?.isSuspended) {
					socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
					socket.destroy();
					return;
				}

				const requestIp = resolveClientIp(request, this.config.trustProxy);
				const limitActor = user?.id ?? (this.config.enableIpRateLimit ? getIpHash(requestIp) : null);
				if (limitActor != null) {
					const rateLimit = await this.rateLimiterService.limit({
						key: 'wsconnect',
						duration: ms('5min'),
						max: 32,
					}, limitActor);
					if (rateLimit != null) {
						const cooldownInSeconds = Math.max(Math.ceil((rateLimit.info.resetMs - Date.now()) / 1000), 0);
						socket.write(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${cooldownInSeconds}\r\n\r\n`);
						socket.destroy();
						return;
					}
				}

				if (socket.destroyed) {
					return;
				}

				const contextId = ContextIdFactory.create();
				this.moduleRef.registerRequestByContextId<ConnectionRequest>({
					user,
					token: app,
				}, contextId);
				const stream = await this.moduleRef.create(MainStreamConnection, contextId);

				try {
					await stream.init();
				} catch (error) {
					stream.dispose();
					throw error;
				}

				if (socket.destroyed) {
					stream.dispose();
					return;
				}

				let upgraded = false;
				this.#wss.handleUpgrade(request, socket, head, (ws) => {
					upgraded = true;
					this.#wss.emit('connection', ws, request, {
						stream, user, app, limitActor,
					});
				});
				if (!upgraded) {
					stream.dispose();
				}
			} catch (error) {
				this.logger.error('WebSocket upgrade error', { error });
				if (!socket.destroyed) {
					socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
					socket.destroy();
				}
			}
		});

		const fanout = new StreamingChannelFanout();

		this.redisForSub.on('message', (_: string, data: string) => {
			const parsed = JSON.parse(data);
			fanout.dispatch(parsed.channel, parsed.message);
		});

		this.#wss.on('connection', async (connection: WebSocket.WebSocket, request: http.IncomingMessage, ctx: {
			stream: MainStreamConnection,
			user: MiLocalUser | null;
			app: MiAccessToken | null;
			limitActor: string | null;
		}) => {
			const { stream, user, limitActor } = ctx;

			connection.on('error', (error) => {
				this.logger.warn(`WebSocket connection error: ${error.message}`);
			});

			let connectionsForClient: Set<WebSocket.WebSocket> | undefined;
			if (limitActor != null) {
				connectionsForClient = this.#connectionsByClient.get(limitActor);
				if (!connectionsForClient) {
					connectionsForClient = new Set();
					this.#connectionsByClient.set(limitActor, connectionsForClient);
				}

				while (connectionsForClient.size >= MAX_CONNECTIONS_PER_CLIENT) {
					const oldestConnection = connectionsForClient.values().next().value;
					if (oldestConnection == null) break;
					oldestConnection.close(1008, 'Disconnected - too many simultaneous connections');
					connectionsForClient.delete(oldestConnection);
				}

				connectionsForClient.add(connection);
			}

			const ev = new EventEmitter();

			// チャンネルの購読 (ev へのリスナー登録) を索引に反映するため、listen より前に登録する
			const detachFromFanout = fanout.attach(ev);

			await stream.listen(ev, connection);

			this.#connections.set(connection, Date.now());

			if (user) this.onUserConnected(user);

			connection.once('close', () => {
				ev.removeAllListeners();
				stream.dispose();
				detachFromFanout();
				this.#connections.delete(connection);
				if (connectionsForClient && limitActor != null) {
					connectionsForClient.delete(connection);
					if (connectionsForClient.size === 0 && this.#connectionsByClient.get(limitActor) === connectionsForClient) {
						this.#connectionsByClient.delete(limitActor);
					}
				}
				if (user) this.onUserDisconnected(user);
			});

			connection.on('pong', () => {
				this.#connections.set(connection, Date.now());
			});
		});

		// 一定期間通信が無いコネクションは実際には切断されている可能性があるため定期的にterminateする
		this.#cleanConnectionsIntervalId = setInterval(() => {
			const now = Date.now();
			for (const [connection, lastActive] of this.#connections.entries()) {
				if (now - lastActive > 1000 * 60 * 2) {
					connection.terminate();
					this.#connections.delete(connection);
				} else {
					connection.ping();
				}
			}
		}, 1000 * 60);
	}

	@bindThis
	private onUserConnected(user: MiLocalUser): void {
		const activeUser = this.#activeUsers.get(user.id);
		if (activeUser) {
			activeUser.connections++;
			return;
		}

		this.usersService.updateLastActiveDate(user);
		this.#activeUsers.set(user.id, {
			connections: 1,
			intervalId: setInterval(() => {
				this.usersService.updateLastActiveDate(user);
			}, 1000 * 60 * 5),
		});
	}

	@bindThis
	private onUserDisconnected(user: MiLocalUser): void {
		const activeUser = this.#activeUsers.get(user.id);
		if (!activeUser) return;

		activeUser.connections--;
		if (activeUser.connections <= 0) {
			clearInterval(activeUser.intervalId);
			this.#activeUsers.delete(user.id);
		}
	}

	@bindThis
	public detach(): Promise<void> {
		if (this.#cleanConnectionsIntervalId) {
			clearInterval(this.#cleanConnectionsIntervalId);
			this.#cleanConnectionsIntervalId = null;
		}
		return new Promise((resolve) => {
			this.#wss.close(() => resolve());
		});
	}
}
