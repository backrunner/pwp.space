/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import { describe, expect, test, vi } from 'vitest';
import type { MiMeta } from '@/models/Meta.js';
import type { MiNote } from '@/models/Note.js';
import type { MiRemoteUser, MiUser } from '@/models/User.js';
import { sanitizeMetaForModerationLog } from '@/server/api/endpoints/admin/update-meta.js';
import Connection from '@/server/api/stream/Connection.js';
import { ApInboxService } from '@/core/activitypub/ApInboxService.js';
import { ReactionService } from '@/core/ReactionService.js';
import Logger from '@/logger.js';
import ChartsUserFollowingEndpoint from '@/server/api/endpoints/charts/user/following.js';
import NotesFeaturedEndpoint from '@/server/api/endpoints/notes/featured.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { meta as changePasswordMeta } from '@/server/api/endpoints/i/change-password.js';
import { meta as deleteAccountMeta } from '@/server/api/endpoints/i/delete-account.js';
import { meta as regenerateTokenMeta } from '@/server/api/endpoints/i/regenerate-token.js';
import { meta as updateEmailMeta } from '@/server/api/endpoints/i/update-email.js';
import { meta as twoFaDoneMeta } from '@/server/api/endpoints/i/2fa/done.js';
import { meta as twoFaKeyDoneMeta } from '@/server/api/endpoints/i/2fa/key-done.js';
import { meta as twoFaRegisterKeyMeta } from '@/server/api/endpoints/i/2fa/register-key.js';
import { meta as twoFaRegisterMeta } from '@/server/api/endpoints/i/2fa/register.js';
import { meta as twoFaRemoveKeyMeta } from '@/server/api/endpoints/i/2fa/remove-key.js';
import { meta as twoFaUnregisterMeta } from '@/server/api/endpoints/i/2fa/unregister.js';

describe('P0 security hardenings', () => {
	describe('P0-2: sanitizeMetaForModerationLog', () => {
		test('redacts all 12 secret fields while preserving non-secret settings and null secrets', () => {
			const input = {
				id: 'x',
				name: 'Misskey',
				url: 'https://example.test',
				hcaptchaSecretKey: 'hcap-secret',
				mcaptchaSecretKey: 'mcap-secret',
				recaptchaSecretKey: 'recap-secret',
				turnstileSecretKey: 'turnstile-secret',
				sensitiveMediaDetectionApiKey: 'smd-secret',
				smtpPass: 'smtp-pass',
				swPrivateKey: 'sw-private',
				deeplAuthKey: 'deepl-key',
				objectStorageAccessKey: 's3-access',
				objectStorageSecretKey: 's3-secret',
				verifymailAuthKey: 'verify-key',
				truemailAuthKey: null,
			} as unknown as MiMeta;

			const sanitized = sanitizeMetaForModerationLog(input);

			expect(sanitized).not.toBe(input);
			expect(sanitized.name).toBe('Misskey');
			expect(sanitized.hcaptchaSecretKey).toBe('<redacted>');
			expect(sanitized.mcaptchaSecretKey).toBe('<redacted>');
			expect(sanitized.recaptchaSecretKey).toBe('<redacted>');
			expect(sanitized.turnstileSecretKey).toBe('<redacted>');
			expect(sanitized.sensitiveMediaDetectionApiKey).toBe('<redacted>');
			expect(sanitized.smtpPass).toBe('<redacted>');
			expect(sanitized.swPrivateKey).toBe('<redacted>');
			expect(sanitized.deeplAuthKey).toBe('<redacted>');
			expect(sanitized.objectStorageAccessKey).toBe('<redacted>');
			expect(sanitized.objectStorageSecretKey).toBe('<redacted>');
			expect(sanitized.verifymailAuthKey).toBe('<redacted>');
			expect(sanitized.truemailAuthKey).toBeNull();
			expect(input.smtpPass).toBe('smtp-pass');
		});
	});

	describe('P0-3 & WS message limit: Connection', () => {
		function createTestConnection(options: {
			userId?: string;
			messageRateLimit?: { burst: number; refillPerSec: number };
		} = {}) {
			const ws = new EventEmitter() as EventEmitter & {
				readyState: number;
				bufferedAmount: number;
				send: ReturnType<typeof vi.fn>;
				close: ReturnType<typeof vi.fn>;
				terminate: ReturnType<typeof vi.fn>;
			};
			ws.readyState = 1;
			ws.bufferedAmount = 0;
			ws.send = vi.fn();
			ws.close = vi.fn();
			ws.terminate = vi.fn();

			const connection = new Connection(
				{} as never,
				{} as never,
				{
					userFollowingsCache: { fetch: vi.fn().mockResolvedValue({}) },
				} as never,
				{} as never,
				{} as never,
				{ ugcVisibilityForVisitor: 'all' } as never,
				{
					user: options.userId ? ({ id: options.userId } as MiUser) : null,
					token: null,
					messageRateLimit: options.messageRateLimit,
				},
			);

			const subscriber = new EventEmitter();
			return { connection, subscriber, ws };
		}

		test('masks other voters userId with per-delivery anonymous id without mutating shared event payload', async () => {
			const viewerA = createTestConnection({ userId: 'viewerA' });
			const viewerB = createTestConnection({ userId: 'viewerB' });
			const voterSelf = createTestConnection({ userId: 'voter1' });

			await viewerA.connection.listen(viewerA.subscriber, viewerA.ws as never);
			await viewerB.connection.listen(viewerB.subscriber, viewerB.ws as never);
			await voterSelf.connection.listen(voterSelf.subscriber, voterSelf.ws as never);

			for (const ctx of [viewerA, viewerB, voterSelf]) {
				ctx.ws.emit('message', Buffer.from(JSON.stringify({ type: 'subNote', body: { id: 'note1' } })));
			}
			// Wait a microtask tick for promiseLimit queue to run subNote
			await new Promise(resolve => setTimeout(resolve, 10));

			const sharedPayload = {
				type: 'pollVoted',
				body: {
					id: 'note1',
					userId: 'author1',
					visibility: 'public',
					visibleUserIds: [],
					body: { choice: 0, userId: 'voter1' },
				},
			};

			viewerA.subscriber.emit('noteStream:note1', sharedPayload);
			viewerB.subscriber.emit('noteStream:note1', sharedPayload);
			voterSelf.subscriber.emit('noteStream:note1', sharedPayload);

			const msgA = JSON.parse(viewerA.ws.send.mock.calls[0][0] as string);
			const msgB = JSON.parse(viewerB.ws.send.mock.calls[0][0] as string);
			const msgSelf = JSON.parse(voterSelf.ws.send.mock.calls[0][0] as string);

			expect(msgA.body.body.userId).toMatch(/^anonymous:/);
			expect(msgB.body.body.userId).toMatch(/^anonymous:/);
			expect(msgA.body.body.userId).not.toBe(msgB.body.body.userId);
			expect(msgSelf.body.body.userId).toBe('voter1');
			expect(sharedPayload.body.body.userId).toBe('voter1');

			viewerA.connection.dispose();
			viewerB.connection.dispose();
			voterSelf.connection.dispose();
		});

		test('closes WebSocket connection with 1008 when message token bucket is exhausted', async () => {
			const { connection, subscriber, ws } = createTestConnection({
				userId: 'flooder1',
				messageRateLimit: { burst: 2, refillPerSec: 0 },
			});
			await connection.listen(subscriber, ws as never);

			ws.emit('message', Buffer.from(JSON.stringify({ type: 'subNote', body: { id: 'note1' } })));
			ws.emit('message', Buffer.from(JSON.stringify({ type: 'subNote', body: { id: 'note2' } })));
			expect(ws.close).not.toHaveBeenCalled();

			ws.emit('message', Buffer.from(JSON.stringify({ type: 'subNote', body: { id: 'note3' } })));
			expect(ws.close).toHaveBeenCalledWith(1008, 'Disconnected - too many requests');

			connection.dispose();
		});
	});

	describe('P0-4: password & 2FA endpoint rate limits', () => {
		test('every password-checking and 2FA verification endpoint defines a positive rate limit', () => {
			const metas = [
				changePasswordMeta,
				deleteAccountMeta,
				regenerateTokenMeta,
				updateEmailMeta,
				twoFaDoneMeta,
				twoFaKeyDoneMeta,
				twoFaRegisterKeyMeta,
				twoFaRegisterMeta,
				twoFaRemoveKeyMeta,
				twoFaUnregisterMeta,
			];

			for (const epMeta of metas) {
				expect(epMeta.limit).toBeDefined();
				expect(epMeta.limit.duration).toBeGreaterThan(0);
				expect(epMeta.limit.max).toBeGreaterThan(0);
				expect(epMeta.limit.minInterval).toBeGreaterThan(0);
			}
		});
	});

	describe('P0-5: block remote reactions on localOnly notes', () => {
		test('ApInboxService.like skips remote Like against localOnly local note', async () => {
			const reactionService = { create: vi.fn(), delete: vi.fn() };
			const apNoteService = {
				fetchNote: vi.fn().mockResolvedValue({
					id: 'note1',
					userHost: null,
					localOnly: true,
				} as MiNote),
				extractEmojis: vi.fn(),
			};

			const inbox = new ApInboxService(
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				reactionService as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{ logger: new Logger('ap') } as never,
				apNoteService as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
			);

			const actor = { id: 'remote1', host: 'remote.example', isBot: false } as MiRemoteUser;
			const likeRes = await (inbox as any).like(actor, {
				type: 'Like',
				id: 'https://remote.example/likes/1',
				actor: 'https://remote.example/users/1',
				object: 'https://local.example/notes/note1',
			});
			expect(likeRes).toContain('local-only note');
			expect(reactionService.create).not.toHaveBeenCalled();

			const undoRes = await (inbox as any).undoLike(actor, {
				type: 'Like',
				id: 'https://remote.example/likes/1',
				actor: 'https://remote.example/users/1',
				object: 'https://local.example/notes/note1',
			});
			expect(undoRes).toContain('local-only note');
			expect(reactionService.delete).not.toHaveBeenCalled();
		});

		test('ReactionService.create throws for remote actor reacting to localOnly local note', async () => {
			const reactionService = new ReactionService(
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{ isVisibleForMe: vi.fn().mockResolvedValue(true) } as never,
				{ checkBlocked: vi.fn().mockResolvedValue(false) } as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
			);

			await expect(
				reactionService.create(
					{ id: 'remote1', host: 'remote.example', isBot: false },
					{ id: 'note1', userId: 'local1', userHost: null, localOnly: true } as MiNote,
					'👍',
				),
			).rejects.toThrow(IdentifiableError);
		});
	});

	describe('P0-6: privacy, role policy, and hidden note metadata', () => {
		function createFollowingEndpoint(options: {
			profile?: { followingVisibility: string; followersVisibility: string } | null;
			followingsMap?: Record<string, { withReplies: boolean }>;
			isModerator?: boolean;
		}) {
			const fullChart = {
				local: {
					followings: { total: [5], inc: [1], dec: [0] },
					followers: { total: [6], inc: [2], dec: [0] },
				},
				remote: {
					followings: { total: [7], inc: [1], dec: [0] },
					followers: { total: [8], inc: [3], dec: [1] },
				},
			};
			const chartMock = {
				getChart: vi.fn().mockResolvedValue(structuredClone(fullChart)),
			};
			const cacheMock = {
				userProfileCache: {
					fetch: vi.fn().mockImplementation(() =>
						options.profile === null
							? Promise.reject(new Error('not found'))
							: Promise.resolve(options.profile),
					),
				},
				userFollowingsCache: {
					fetch: vi.fn().mockResolvedValue(options.followingsMap ?? {}),
				},
			};
			const roleMock = {
				isModerator: vi.fn().mockResolvedValue(options.isModerator ?? false),
			};

			const endpoint = new ChartsUserFollowingEndpoint(
				chartMock as never,
				cacheMock as never,
				roleMock as never,
			);

			return { endpoint, chartMock };
		}

		test('charts/user/following enforces private and followers visibility', async () => {
			const emptyTen = new Array(10).fill(0);

			// Both private, anonymous viewer -> empty zero-filled series without querying chart
			{
				const { endpoint, chartMock } = createFollowingEndpoint({
					profile: { followingVisibility: 'private', followersVisibility: 'private' },
				});
				const res = await endpoint.exec({ span: 'day', limit: 10, userId: 'target1' }, null as never, null);
				expect(chartMock.getChart).not.toHaveBeenCalled();
				expect(res.local.followings.total).toEqual(emptyTen);
				expect(res.local.followers.total).toEqual(emptyTen);
			}

			// Followers-only following, public followers -> non-follower sees only followers
			{
				const { endpoint } = createFollowingEndpoint({
					profile: { followingVisibility: 'followers', followersVisibility: 'public' },
					followingsMap: {},
				});
				const res = await endpoint.exec({ span: 'day', limit: 10, userId: 'target1' }, { id: 'viewer1' } as never, null);
				expect(res.local.followers.total).toEqual([6]);
				expect(res.local.followings.total).toEqual(emptyTen);
				expect(res.remote.followings.total).toEqual(emptyTen);
			}

			// Followers-only following -> approved follower sees followings
			{
				const { endpoint } = createFollowingEndpoint({
					profile: { followingVisibility: 'followers', followersVisibility: 'private' },
					followingsMap: { target1: { withReplies: false } },
				});
				const res = await endpoint.exec({ span: 'day', limit: 10, userId: 'target1' }, { id: 'viewer1' } as never, null);
				expect(res.local.followings.total).toEqual([5]);
				expect(res.local.followers.total).toEqual(emptyTen);
			}

			// Target self & moderator bypass restrictions
			for (const viewer of [{ id: 'target1', isMod: false }, { id: 'mod1', isMod: true }]) {
				const { endpoint } = createFollowingEndpoint({
					profile: { followingVisibility: 'private', followersVisibility: 'private' },
					isModerator: viewer.isMod,
				});
				const res = await endpoint.exec({ span: 'day', limit: 10, userId: 'target1' }, { id: viewer.id } as never, null);
				expect(res.local.followings.total).toEqual([5]);
				expect(res.local.followers.total).toEqual([6]);
			}

			// Nonexistent profile -> zero-filled chart of requested limit
			{
				const { endpoint, chartMock } = createFollowingEndpoint({ profile: null });
				const res = await endpoint.exec({ span: 'day', limit: 10, userId: 'missing1' }, null as never, null);
				expect(chartMock.getChart).not.toHaveBeenCalled();
				expect(res.local.followings.total).toEqual(emptyTen);
			}
		});

		test('notes/featured throws LTL_DISABLED when role policy sets ltlAvailable = false', async () => {
			const featuredService = {
				getGlobalNotesRanking: vi.fn(),
				getInChannelNotesRanking: vi.fn(),
			};
			const endpoint = new NotesFeaturedEndpoint(
				{} as never,
				{} as never,
				{} as never,
				featuredService as never,
				{} as never,
				{ getUserPolicies: vi.fn().mockResolvedValue({ ltlAvailable: false }) } as never,
			);

			await expect(endpoint.exec({ limit: 10 }, null, null)).rejects.toMatchObject({
				code: 'LTL_DISABLED',
			});
			expect(featuredService.getGlobalNotesRanking).not.toHaveBeenCalled();
		});

		test('NoteEntityService.hideNote clears updatedAt', () => {
			const service = new NoteEntityService(
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
			);
			const packed = {
				id: 'note1',
				updatedAt: '2026-01-01T00:00:00.000Z',
				visibleUserIds: ['u1'],
				fileIds: ['f1'],
				files: [{}],
				text: 'secret',
				poll: { multiple: false, expiresAt: null, choices: [] },
				cw: 'cw',
				isHidden: false,
			} as any;

			service.hideNote(packed);

			expect(packed.updatedAt).toBeUndefined();
			expect(packed.visibleUserIds).toBeUndefined();
			expect(packed.text).toBeNull();
			expect(packed.cw).toBeNull();
			expect(packed.poll).toBeUndefined();
			expect(packed.isHidden).toBe(true);
		});
	});
});
