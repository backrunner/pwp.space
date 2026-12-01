/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { ApiCallService } from '@/server/api/ApiCallService.js';
import Logger from '@/logger.js';
import { envOption } from '@/env.js';
import { logManager } from '@/logging/logging-runtime.js';
import { PrettyConsoleBackend } from '@/logging/PrettyConsoleBackend.js';
import type { LogBackend } from '@/logging/LogBackend.js';
import type { LogRecord } from '@/logging/types.js';

/** API失敗ログを確認するための最小Fastify応答を作成します。 */
function createReply() {
	return {
		code: vi.fn(),
		header: vi.fn(),
		send: vi.fn(),
	};
}

/** APIサービスの依存関係を最小限の仮実装へ差し替えます。 */
function createService(options: {
	user?: { id: string; isSuspended: boolean; approved: boolean } | null;
	approvalRequiredForSignup?: boolean;
	enableIpRateLimit?: boolean;
	rateLimitResult?: unknown;
} = {}) {
	const authenticateService = {
		authenticate: vi.fn().mockResolvedValue([options.user ?? null, null]),
	};
	const telemetryService = {
		startSpan: vi.fn((_name: string, callback: () => unknown) => callback()),
		captureMessage: vi.fn(),
	};
	const metaService = {
		fetch: vi.fn().mockResolvedValue({ approvalRequiredForSignup: options.approvalRequiredForSignup ?? false }),
	};
	const rateLimiterService = {
		limit: vi.fn().mockResolvedValue(options.rateLimitResult ?? null),
	};
	const roleService = {
		getUserPolicies: vi.fn().mockResolvedValue({ rateLimitFactor: 1 }),
	};
	const config = {
		enableIpRateLimit: options.enableIpRateLimit ?? true,
	};
	const apiLoggerService = { logger: new Logger('api') };

	const service = new ApiCallService(
		{} as never,
		config as never,
		{} as never,
		authenticateService as never,
		metaService as never,
		rateLimiterService as never,
		roleService as never,
		apiLoggerService as never,
		telemetryService as never,
	);
	return { service, telemetryService, rateLimiterService };
}

describe('ApiCallService structured error logging', () => {
	test('rejects an unapproved account when signup approval is required', async () => {
		const { service } = createService({
			user: { id: 'user-id', isSuspended: false, approved: false },
			approvalRequiredForSignup: true,
		});
		try {
			const reply = createReply();
			const endpoint = {
				name: 'i',
				meta: { requireCredential: true },
				params: {},
				exec: vi.fn(),
			};
			const request = {
				method: 'POST',
				body: {},
				query: {},
				headers: {},
				ip: '127.0.0.1',
			};

			await service.handleRequest(endpoint as never, request as never, reply as never);

			expect(reply.code).toHaveBeenCalledWith(403);
			expect(reply.send).toHaveBeenCalledWith({
				error: expect.objectContaining({ code: 'YOUR_ACCOUNT_NOT_APPROVED' }),
			});
			expect(endpoint.exec).not.toHaveBeenCalled();
		} finally {
			service.dispose();
		}
	});

	test('redacts API credentials and serializes the endpoint error', async () => {
		const write = vi.fn<LogBackend['write']>();
		logManager.setBackend({ write });
		const previousQuiet = envOption.quiet;
		envOption.quiet = false;
		const { service, telemetryService } = createService();
		try {
			const reply = createReply();
			const endpoint = {
				name: 'notes/show',
				meta: {},
				params: {},
				exec: vi.fn().mockRejectedValue(new TypeError('broken endpoint')),
			};
			const request = {
				method: 'POST',
				body: {
					i: 'native-token',
					password: 'password',
					options: { visible: true },
				},
				query: {},
				headers: {},
				ip: '127.0.0.1',
			};

			await service.handleRequest(endpoint as never, request as never, reply as never);

			const record = write.mock.calls[0][0] as LogRecord;
			expect(record).toMatchObject({
				eventName: 'api.endpoint.failed',
				attributes: {
					'api.endpoint': 'notes/show',
					'api.params': {
						i: '[REDACTED]',
						password: '[REDACTED]',
						options: { visible: true },
					},
				},
				error: { type: 'TypeError', message: 'broken endpoint' },
			});
			expect(record.attributes?.['error.id']).toEqual(expect.any(String));
			expect(telemetryService.captureMessage.mock.calls[0][1].extra).not.toHaveProperty('ps');
		} finally {
			service.dispose();
			envOption.quiet = previousQuiet;
			logManager.setBackend(new PrettyConsoleBackend({ output: () => undefined }));
		}
	});

	test('applies fallback rate limit to endpoints without meta.limit', async () => {
		const { service, rateLimiterService } = createService({
			enableIpRateLimit: true,
		});
		try {
			const reply = createReply();
			const endpoint = {
				name: 'notes/show',
				meta: {},
				params: {},
				exec: vi.fn().mockResolvedValue({ id: 'note-1' }),
			};
			const request = {
				method: 'POST',
				body: {},
				query: {},
				headers: {},
				ip: '203.0.113.10',
			};

			await service.handleRequest(endpoint as never, request as never, reply as never);

			expect(rateLimiterService.limit).toHaveBeenCalledWith(
				{ duration: 60_000, max: 300, key: 'notes/show' },
				expect.any(String),
				1,
			);
			expect(endpoint.exec).toHaveBeenCalledOnce();
		} finally {
			service.dispose();
		}
	});

	test('returns 429 with Retry-After when fallback rate limit triggers', async () => {
		const resetMs = Date.now() + 5000;
		const { service } = createService({
			enableIpRateLimit: true,
			rateLimitResult: {
				code: 'RATE_LIMIT_EXCEEDED',
				info: { remaining: 0, total: 10, reset: Math.ceil(resetMs / 1000), resetMs },
			},
		});
		try {
			const reply = createReply();
			const endpoint = {
				name: 'notes/show',
				meta: {},
				params: {},
				exec: vi.fn(),
			};
			const request = {
				method: 'POST',
				body: {},
				query: {},
				headers: {},
				ip: '203.0.113.10',
			};

			await service.handleRequest(endpoint as never, request as never, reply as never);

			expect(reply.code).toHaveBeenCalledWith(429);
			expect(reply.header).toHaveBeenCalledWith('Retry-After', expect.stringMatching(/^[1-9]\d*$/));
			expect(reply.send).toHaveBeenCalledWith({
				error: expect.objectContaining({ code: 'RATE_LIMIT_EXCEEDED' }),
			});
			expect(endpoint.exec).not.toHaveBeenCalled();
		} finally {
			service.dispose();
		}
	});
});
