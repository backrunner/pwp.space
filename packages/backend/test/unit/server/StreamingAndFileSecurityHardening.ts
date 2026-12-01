/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import * as http from 'node:http';
import * as path from 'node:path';
import Fastify from 'fastify';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Config } from '@/config.js';
import Logger from '@/logger.js';
import { LoggerService } from '@/core/LoggerService.js';
import { FileServerService } from '@/server/FileServerService.js';
import { MAX_CONNECTIONS_PER_CLIENT, StreamingApiServerService } from '@/server/api/StreamingApiServerService.js';

function createLoggerService() {
	return {
		getLogger: vi.fn(() => new Logger('test')),
	} as unknown as LoggerService;
}

describe('P0-7, P1-10, P1-11: Streaming & FileServer hardening', () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			const fn = cleanups.pop()!;
			await fn();
		}
	});

	describe('StreamingApiServerService', () => {
		function createStreamingService(options: {
			rateLimitResult?: unknown;
			user?: { id: string; isSuspended: boolean } | null;
		} = {}) {
			const config = {
				trustProxy: false,
				enableIpRateLimit: true,
			} as unknown as Config;

			const redisForSub = new EventEmitter();
			const authenticateService = {
				authenticate: vi.fn().mockResolvedValue([options.user ?? null, null]),
			};
			const usersService = {
				updateLastActiveDate: vi.fn(),
			};
			const rateLimiterService = {
				limit: vi.fn().mockResolvedValue(options.rateLimitResult ?? null),
			};

			const createdStreams: Array<{
				init: ReturnType<typeof vi.fn>;
				listen: ReturnType<typeof vi.fn>;
				dispose: ReturnType<typeof vi.fn>;
			}> = [];
			const fakeModuleRef = {
				registerRequestByContextId: vi.fn(),
				create: vi.fn(async () => {
					const stream = {
						init: vi.fn().mockResolvedValue(undefined),
						listen: vi.fn().mockResolvedValue(undefined),
						dispose: vi.fn(),
					};
					createdStreams.push(stream);
					return stream;
				}),
			};

			const service = new StreamingApiServerService(
				config,
				redisForSub as never,
				fakeModuleRef as never,
				authenticateService as never,
				usersService as never,
				rateLimiterService as never,
				createLoggerService(),
			);

			const server = http.createServer();
			service.attach(server);

			return { service, server, rateLimiterService, createdStreams };
		}

		async function listenEphemeral(server: http.Server): Promise<number> {
			await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
			const addr = server.address();
			if (addr == null || typeof addr === 'string') {
				throw new Error('Unexpected address');
			}
			return addr.port;
		}

		test('returns 429 with Retry-After on upgrade when wsconnect rate limit triggers', async () => {
			const resetMs = Date.now() + 30_000;
			const { service, server } = createStreamingService({
				rateLimitResult: {
					code: 'RATE_LIMIT_EXCEEDED',
					info: { remaining: 0, total: 32, reset: Math.ceil(resetMs / 1000), resetMs },
				},
			});
			cleanups.push(async () => {
				await service.detach();
				await new Promise<void>(resolve => server.close(() => resolve()));
			});

			const port = await listenEphemeral(server);

			const response = await new Promise<{ statusCode: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
				const req = http.get(`http://127.0.0.1:${port}/streaming`, {
					headers: {
						Connection: 'Upgrade',
						Upgrade: 'websocket',
						'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
						'Sec-WebSocket-Version': '13',
					},
				});
				req.on('response', res => {
					res.resume();
					resolve({ statusCode: res.statusCode ?? 0, headers: res.headers });
				});
				req.on('error', reject);
			});

			expect(response.statusCode).toBe(429);
			expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
		});

		test('closes oldest WebSocket connection with 1008 when exceeding MAX_CONNECTIONS_PER_CLIENT', async () => {
			const { service, server } = createStreamingService({
				user: { id: 'ws-user-1', isSuspended: false },
			});
			const sockets: WebSocket[] = [];
			cleanups.push(async () => {
				for (const ws of sockets) {
					if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
						ws.terminate();
					}
				}
				await service.detach();
				await new Promise<void>(resolve => server.close(() => resolve()));
			});

			const port = await listenEphemeral(server);

			const openSocket = () => new Promise<WebSocket>((resolve, reject) => {
				const ws = new WebSocket(`ws://127.0.0.1:${port}/streaming`);
				ws.once('open', () => resolve(ws));
				ws.once('error', reject);
			});

			for (let i = 0; i < MAX_CONNECTIONS_PER_CLIENT; i++) {
				sockets.push(await openSocket());
			}

			const firstClosedPromise = new Promise<{ code: number; reason: string }>(resolve => {
				sockets[0].once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
			});

			sockets.push(await openSocket());
			const firstClosed = await firstClosedPromise;

			expect(firstClosed.code).toBe(1008);
			expect(firstClosed.reason).toContain('too many simultaneous connections');
		});

		test('handles invalid HTTP upgrade frames, disposes aborted streams, and rejects malformed URLs with 400 without crashing', async () => {
			const { service, server, createdStreams } = createStreamingService();
			cleanups.push(async () => {
				await service.detach();
				await new Promise<void>(resolve => server.close(() => resolve()));
			});

			const port = await listenEphemeral(server);

			// Invalid WebSocket upgrade headers -> ws emits wsClientError and created stream is disposed
			await new Promise<void>((resolve) => {
				const req = http.get(`http://127.0.0.1:${port}/streaming`, {
					headers: {
						Connection: 'Upgrade',
						Upgrade: 'websocket',
					},
				});
				req.on('close', () => resolve());
				req.on('error', () => resolve());
			});
			expect(createdStreams).toHaveLength(1);
			expect(createdStreams[0].dispose).toHaveBeenCalledOnce();

			// Malformed URL on upgrade event is rejected with 400 Bad Request cleanly
			const fakeSocket = {
				destroyed: false,
				write: vi.fn(),
				destroy: vi.fn(),
			};
			server.emit('upgrade', { url: 'http://[::1', headers: {} }, fakeSocket, Buffer.alloc(0));
			await new Promise(resolve => setTimeout(resolve, 10));
			expect(fakeSocket.write).toHaveBeenCalledWith('HTTP/1.1 400 Bad Request\r\n\r\n');
			expect(fakeSocket.destroy).toHaveBeenCalled();
		});
	});

	describe('P1-10: FileServerService rate limiting', () => {
		function createFileServer(rateLimitFn: (...args: any[]) => Promise<any>) {
			const config = {
				url: 'https://example.test',
				rootDir: path.resolve('../..'),
				enableIpRateLimit: true,
				externalMediaProxyEnabled: false,
			} as unknown as Config;

			const fileServer = new FileServerService(
				config,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				createLoggerService(),
				{ limit: rateLimitFn } as never,
				{ authenticate: vi.fn().mockResolvedValue([null, null]) } as never,
			);

			const fastify = Fastify();
			fileServer.createServer(fastify, {}, () => {});
			return fastify;
		}

		test('returns 429 with Retry-After and RATE_LIMIT_EXCEEDED on /proxy and strips credentials from key', async () => {
			const resetMs = Date.now() + 60_000;
			const limitFn = vi.fn().mockResolvedValue({
				code: 'RATE_LIMIT_EXCEEDED',
				info: { remaining: 0, total: 30, reset: Math.ceil(resetMs / 1000), resetMs },
			});
			const fastify = createFileServer(limitFn);
			await fastify.ready();
			cleanups.push(() => fastify.close());

			const targetUrl = encodeURIComponent('https://user:secret@remote.example/pic.png');
			const res = await fastify.inject({
				method: 'GET',
				url: `/proxy/pic.png?url=${targetUrl}`,
				headers: { 'user-agent': 'Mozilla/5.0' },
			});

			expect(res.statusCode).toBe(429);
			expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
			expect(res.json()).toEqual({
				message: 'Rate limit exceeded. Please try again later.',
				code: 'RATE_LIMIT_EXCEEDED',
			});
			expect(limitFn).toHaveBeenCalledWith(
				{
					key: '/proxy/https://remote.example/pic.png',
					max: 30,
					duration: 1000 * 60 * 10,
				},
				expect.any(String),
			);
		});

		test('checks both per-resource and shared /files/ rate limits and returns 429 on shared overflow', async () => {
			const resetMs = Date.now() + 120_000;
			const limitFn = vi.fn()
				.mockResolvedValueOnce(null)
				.mockResolvedValueOnce({
					code: 'RATE_LIMIT_EXCEEDED',
					info: { remaining: 0, total: 3600, reset: Math.ceil(resetMs / 1000), resetMs },
				});
			const fastify = createFileServer(limitFn);
			await fastify.ready();
			cleanups.push(() => fastify.close());

			const res = await fastify.inject({
				method: 'GET',
				url: '/files/abc123',
			});

			expect(res.statusCode).toBe(429);
			expect(limitFn).toHaveBeenNthCalledWith(1, { key: '/files/abc123', max: 120, duration: 1000 * 60 * 10 }, expect.any(String));
			expect(limitFn).toHaveBeenNthCalledWith(2, { key: '/files/', max: 3600, duration: 1000 * 60 * 60 }, expect.any(String));
		});
	});
});
