/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import Fastify from 'fastify';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Config } from '@/config.js';
import type { MiMeta } from '@/models/Meta.js';
import type { MiNote } from '@/models/Note.js';
import type { MiRemoteUser } from '@/models/User.js';
import Logger from '@/logger.js';
import { UtilityService } from '@/core/UtilityService.js';
import { assertApUrl } from '@/core/activitypub/misc/assert-ap-url.js';
import { ApRequestCreator, ApRequestService } from '@/core/activitypub/ApRequestService.js';
import { FetchAllowSoftFailMask } from '@/core/activitypub/misc/check-against-url.js';
import { Resolver } from '@/core/activitypub/ApResolverService.js';
import { ApPersonService } from '@/core/activitypub/models/ApPersonService.js';
import { ApNoteService } from '@/core/activitypub/models/ApNoteService.js';
import { NoteEditService } from '@/core/NoteEditService.js';
import { NoteCreateService } from '@/core/NoteCreateService.js';
import { ActivityPubServerService } from '@/server/ActivityPubServerService.js';
import { genRsaKeyPair } from '@/misc/gen-key-pair.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { StatusError } from '@/misc/status-error.js';

function createConfig(overrides: Partial<Config> = {}): Config {
	return {
		url: 'https://local.example',
		host: 'local.example',
		hostname: 'local.example',
		scheme: 'https',
		wsScheme: 'wss',
		userAgent: 'MisskeyTest/1.0',
		authorizedFetch: false,
		...overrides,
	} as unknown as Config;
}

function createMeta(overrides: Partial<MiMeta> = {}): MiMeta {
	return {
		federation: 'all',
		federationHosts: [],
		blockedHosts: [],
		silencedHosts: [],
		sensitiveWords: [],
		prohibitedWords: [],
		signToActivityPubGet: true,
		enableFanoutTimeline: false,
		...overrides,
	} as unknown as MiMeta;
}

describe('P1-12, P1-13, P1-14: Federation security hardenings', () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()!();
		}
	});

	describe('assertApUrl & protocol checks', () => {
		test('accepts HTTPS URLs and rejects invalid URLs, fragments, and unsafe schemes', () => {
			expect(assertApUrl('https://remote.example/users/alice').href).toBe('https://remote.example/users/alice');
			expect(() => assertApUrl('not-a-url')).toThrow(IdentifiableError);
			expect(() => assertApUrl('https://remote.example/users/alice#key')).toThrow(IdentifiableError);
			expect(() => assertApUrl('javascript:alert(1)')).toThrow(IdentifiableError);
			expect(() => assertApUrl('file:///etc/passwd')).toThrow(IdentifiableError);
		});

		test('rejects HTTP URLs in production while allowing HTTPS', () => {
			const previousEnv = process.env.NODE_ENV;
			process.env.NODE_ENV = 'production';
			try {
				expect(() => assertApUrl('http://remote.example/users/alice')).toThrow(IdentifiableError);
				expect(assertApUrl('https://remote.example/users/alice').protocol).toBe('https:');
			} finally {
				process.env.NODE_ENV = previousEnv;
			}
		});
	});

	describe('P1-12: ApRequestService.signedGet redirect hardening', () => {
		async function setupApRequest(blockedHosts: string[] = []) {
			const config = createConfig();
			const meta = createMeta({ blockedHosts });
			const utilityService = new UtilityService(config, meta);
			const keypair = await genRsaKeyPair();
			const httpRequestService = {
				send: vi.fn(),
			};
			const service = new ApRequestService(
				config,
				{ getUserKeypair: vi.fn().mockResolvedValue({ privateKey: keypair.privateKey, publicKey: keypair.publicKey }) } as never,
				httpRequestService as never,
				{ getLogger: () => new Logger('ap-request') } as never,
				utilityService,
			);
			return { service, httpRequestService };
		}

		function makeResponse(init: {
			status: number;
			ok: boolean;
			url?: string;
			headers?: Record<string, string>;
			json?: unknown;
			text?: string;
		}) {
			const headerMap = new Map(
				Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
			);
			return {
				status: init.status,
				statusText: init.ok ? 'OK' : 'Redirect',
				ok: init.ok,
				url: init.url ?? '',
				body: {
					resume: vi.fn(),
				},
				headers: {
					get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
				},
				json: vi.fn().mockResolvedValue(init.json),
				text: vi.fn().mockResolvedValue(init.text ?? ''),
			};
		}

		test('manually follows redirects with followRedirects: false, resolves relative Location, drains redirect body, and re-signs each hop', async () => {
			const { service, httpRequestService } = await setupApRequest();
			const targetActivity = {
				'@context': 'https://www.w3.org/ns/activitystreams',
				id: 'https://remote.example/redirected-path',
				type: 'Note',
			};
			const redirectRes = makeResponse({
				status: 302,
				ok: false,
				headers: { location: '/redirected-path' },
			});

			httpRequestService.send
				.mockResolvedValueOnce(redirectRes)
				.mockResolvedValueOnce(makeResponse({
					status: 200,
					ok: true,
					url: 'https://remote.example/redirected-path',
					headers: { 'content-type': 'application/activity+json' },
					json: targetActivity,
				}));

			const result = await service.signedGet('https://remote.example/notes/start', { id: 'actor1' }, FetchAllowSoftFailMask.NonCanonicalId);
			expect(result).toEqual(targetActivity);
			expect(redirectRes.body.resume).toHaveBeenCalledOnce();
			expect(httpRequestService.send).toHaveBeenCalledTimes(2);

			const firstCallArgs = httpRequestService.send.mock.calls[0];
			const secondCallArgs = httpRequestService.send.mock.calls[1];
			expect(firstCallArgs[0]).toBe('https://remote.example/notes/start');
			expect(firstCallArgs[2]).toMatchObject({ followRedirects: false });
			expect(secondCallArgs[0]).toBe('https://remote.example/redirected-path');
			expect(secondCallArgs[2]).toMatchObject({ followRedirects: false });
			expect(firstCallArgs[1].headers.signature).not.toBe(secondCallArgs[1].headers.signature);
		});

		test('does not follow HTML alternate link after a cross-origin redirect', async () => {
			const { service, httpRequestService } = await setupApRequest();
			httpRequestService.send
				.mockResolvedValueOnce(makeResponse({
					status: 302,
					ok: false,
					headers: { location: 'https://other.example/page.html' },
				}))
				.mockResolvedValueOnce(makeResponse({
					status: 200,
					ok: true,
					url: 'https://other.example/page.html',
					headers: { 'content-type': 'text/html' },
					text: '<html><head><link rel="alternate" type="application/activity+json" href="/note.ap"></head></html>',
				}));

			await expect(
				service.signedGet('https://allowed.example/notes/start', { id: 'actor1' }, FetchAllowSoftFailMask.CrossOrigin),
			).rejects.toThrow();
			expect(httpRequestService.send).toHaveBeenCalledTimes(2);
		});

		test('rejects more than 3 redirects', async () => {
			const { service, httpRequestService } = await setupApRequest();
			httpRequestService.send.mockResolvedValue(makeResponse({
				status: 302,
				ok: false,
				headers: { location: 'https://remote.example/hop' },
			}));

			await expect(
				service.signedGet('https://remote.example/start', { id: 'actor1' }),
			).rejects.toThrow(StatusError);
			expect(httpRequestService.send).toHaveBeenCalledTimes(4);
		});

		test('blocks redirects to federation-blocked hosts before sending hop request', async () => {
			const { service, httpRequestService } = await setupApRequest(['evil.example']);
			httpRequestService.send.mockResolvedValueOnce(makeResponse({
				status: 302,
				ok: false,
				headers: { location: 'https://evil.example/secret' },
			}));

			await expect(
				service.signedGet('https://allowed.example/note/1', { id: 'actor1' }),
			).rejects.toThrow(/blocked instance/);
			expect(httpRequestService.send).toHaveBeenCalledTimes(1);
		});
	});

	describe('P1-12 & P1-14: Resolver, ApPersonService, and ApNoteService validation', () => {
		function createResolver(blockedHosts: string[] = []) {
			const config = createConfig();
			const meta = createMeta({ blockedHosts, signToActivityPubGet: false });
			const utilityService = new UtilityService(config, meta);
			const httpRequestService = { getActivityJson: vi.fn() };
			const resolver = new Resolver(
				config,
				meta,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				utilityService,
				{} as never,
				{} as never,
				httpRequestService as never,
				{} as never,
				{} as never,
				{ getLogger: () => new Logger('ap-resolve') } as never,
			);
			return { resolver, httpRequestService };
		}

		test('Resolver.resolve rejects objects whose final id points to a blocked host', async () => {
			const { resolver, httpRequestService } = createResolver(['blocked.example']);
			httpRequestService.getActivityJson.mockResolvedValue({
				'@context': 'https://www.w3.org/ns/activitystreams',
				id: 'https://blocked.example/users/mallory',
				type: 'Person',
			});

			await expect(resolver.resolve('https://allowed.example/users/proxy')).rejects.toThrow(IdentifiableError);
		});

		test('Resolver.resolveCollection rejects cross-origin URI before fetching and cross-origin resolved id', async () => {
			const { resolver, httpRequestService } = createResolver();
			await expect(
				resolver.resolveCollection('https://evil.example/col', 'https://alice.example/users/1'),
			).rejects.toThrow(IdentifiableError);
			expect(httpRequestService.getActivityJson).not.toHaveBeenCalled();

			httpRequestService.getActivityJson.mockResolvedValueOnce({
				'@context': 'https://www.w3.org/ns/activitystreams',
				id: 'https://evil.example/users/1/featured',
				type: 'OrderedCollection',
				totalItems: 0,
				orderedItems: [],
			});
			await expect(
				resolver.resolveCollection('https://alice.example/users/1/featured', 'https://alice.example/users/1'),
			).rejects.toThrow(IdentifiableError);
		});

		test('ApPersonService.validateActor rejects cross-host featured collection', () => {
			const config = createConfig();
			const meta = createMeta();
			const utilityService = new UtilityService(config, meta);
			const personService = new ApPersonService(
				{ get: (k: string) => k === 'UtilityService' ? utilityService : { logger: new Logger('ap') } } as never,
				config,
				meta,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
			);
			personService.onModuleInit();

			expect(() => (personService as any).validateActor({
				type: 'Person',
				id: 'https://alice.example/users/1',
				preferredUsername: 'alice',
				inbox: 'https://alice.example/inbox',
				outbox: 'https://alice.example/outbox',
				featured: 'https://evil.example/collections/featured',
			}, 'https://alice.example/users/1')).toThrow(/different host/);
		});

		test('ApNoteService.validateNote rejects invalid/fragment URIs', () => {
			const config = createConfig();
			const meta = createMeta();
			const utilityService = new UtilityService(config, meta);
			const apNoteService = new ApNoteService(
				config,
				{} as never,
				meta,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				utilityService,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{ logger: new Logger('ap') } as never,
			);

			const err = apNoteService.validateNote({
				id: 'https://alice.example/notes/1',
				type: 'Note',
				attributedTo: 'https://alice.example/users/1',
			}, 'https://alice.example/notes/1#frag');
			expect(err).toBeInstanceOf(IdentifiableError);
		});
	});

	describe('P1-12: NoteCreateService & NoteEditService quote/reply loop & permission guards', () => {
		function makeNote(partial: Partial<MiNote>): MiNote {
			return {
				id: 'n0',
				updatedAt: null,
				replyId: null,
				reply: null,
				renoteId: null,
				renote: null,
				threadId: null,
				text: 'hello',
				name: null,
				cw: null,
				userId: 'author1',
				user: null,
				localOnly: false,
				reactionAcceptance: null,
				renoteCount: 0,
				repliesCount: 0,
				clippedCount: 0,
				pageCount: 0,
				reactions: {},
				visibility: 'public',
				uri: null,
				url: null,
				fileIds: [],
				attachedFileTypes: [],
				visibleUserIds: [],
				mentions: [],
				mentionedRemoteUsers: '[]',
				reactionAndUserPairCache: [],
				emojis: [],
				tags: [],
				hasPoll: false,
				channelId: null,
				channel: null,
				userHost: null,
				replyUserId: null,
				replyUserHost: null,
				renoteUserId: null,
				renoteUserHost: null,
				renoteChannelId: null,
				...partial,
			} as MiNote;
		}

		function createNoteCreate(options: { isVisibleForMe?: boolean; blocked?: boolean } = {}) {
			const config = createConfig();
			const meta = createMeta();
			const utilityService = new UtilityService(config, meta);
			const service = new NoteCreateService(
				config,
				meta,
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
				{} as never,
				{} as never,
				{ isVisibleForMe: vi.fn().mockResolvedValue(options.isVisibleForMe ?? true) } as never,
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
				{} as never,
				{ getUserPolicies: vi.fn().mockResolvedValue({ canPublicNote: true }) } as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				utilityService,
				{ checkBlocked: vi.fn().mockResolvedValue(options.blocked ?? false) } as never,
				{} as never,
			);
			cleanups.push(() => service.dispose());
			return service;
		}

		function createNoteEdit(options: {
			targetNote: MiNote;
			notesById?: Record<string, Partial<MiNote>>;
			isVisibleForMe?: boolean;
			blocked?: boolean;
		}) {
			const findOne = vi.fn().mockImplementation(async ({ where }: any) => options.notesById?.[where.id] ?? null);
			const findOneByOrFail = vi.fn().mockImplementation(async ({ id }: any) => {
				if (id === options.targetNote.id) return options.targetNote;
				if (options.notesById?.[id]) return options.notesById[id];
				return options.targetNote;
			});
			const db = {
				transaction: vi.fn().mockImplementation(async (cb: any) => {
					const manager = {
						findOneOrFail: vi.fn().mockResolvedValue(options.targetNote),
						update: vi.fn().mockResolvedValue(undefined),
						insert: vi.fn().mockResolvedValue(undefined),
						findOneByOrFail: vi.fn().mockResolvedValue(options.targetNote),
					};
					return await cb(manager);
				}),
			};
			const service = new NoteEditService(
				db as never,
				{ findOneByOrFail: vi.fn().mockResolvedValue({ id: options.targetNote.userId }) } as never,
				{
					findOneByOrFail,
					findOne,
				} as never,
				{ findBy: vi.fn().mockResolvedValue([]) } as never,
				{} as never,
				{} as never,
				{ findBy: vi.fn().mockResolvedValue([]) } as never,
				{ isRemoteUser: vi.fn().mockReturnValue(false), isLocalUser: vi.fn().mockReturnValue(true) } as never,
				{
					isQuote: vi.fn().mockReturnValue(true),
					isVisibleForMe: vi.fn().mockResolvedValue(options.isVisibleForMe ?? true),
					ExtractMentionedUsers: vi.fn().mockResolvedValue([]),
				} as never,
				{ gen: vi.fn().mockReturnValue('hist1') } as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{ getUserPolicies: vi.fn().mockResolvedValue({ canEditNote: true }) } as never,
				{ fetch: vi.fn().mockResolvedValue(createMeta()) } as never,
				{} as never,
				{} as never,
				{ checkProhibitedWordsContain: vi.fn().mockReturnValue(false) } as never,
				{ checkBlocked: vi.fn().mockResolvedValue(options.blocked ?? false) } as never,
				{} as never,
				{} as never,
			);
			cleanups.push(() => service.dispose());
			return { service, findOne };
		}

		test('NoteCreateService rejects pure renote targets, remote localOnly quotes, invisible local replies, and blocked quotes', async () => {
			const pureRenote = makeNote({ id: 'pure', renoteId: 'orig', text: null, cw: null, fileIds: [], hasPoll: false });
			const localOnlyNote = makeNote({ id: 'localonly', userId: 'localAuthor', userHost: null, localOnly: true });
			const invisibleLocalNote = makeNote({ id: 'invisible', userId: 'localAuthor', userHost: null, visibility: 'followers' });
			const blockerNote = makeNote({ id: 'blockedNote', userId: 'blocker', userHost: null });
			const remoteActor = { id: 'remote1', username: 'r', host: 'remote.example', isBot: false, isCat: false };
			const localViewer = { id: 'local2', username: 'l', host: null, isBot: false, isCat: false };

			await expect(
				createNoteCreate().create(localViewer, { text: 'quote', renote: pureRenote }),
			).rejects.toThrow(/pure renote/);

			await expect(
				createNoteCreate().create(remoteActor, { text: 'quote', renote: localOnlyNote }),
			).rejects.toThrow(/local-only note/);

			await expect(
				createNoteCreate({ isVisibleForMe: false }).create(localViewer, { text: 'reply', reply: invisibleLocalNote }),
			).rejects.toThrow(/invisible note/);

			await expect(
				createNoteCreate({ blocked: true }).create(localViewer, { text: 'quote', renote: blockerNote }),
			).rejects.toThrow(/blocked/);
		});

		test('NoteEditService rejects self-quote, circular quote chain, self-reply, and remote localOnly quotes, while skipping loop walk when replyId/renoteId are unchanged', async () => {
			const author = { id: 'author1', username: 'a', host: null, isBot: false, isCat: false };
			const target = makeNote({ id: 'target1', userId: 'author1' });

			// Self-quote
			await expect(
				createNoteEdit({ targetNote: target }).service.edit(author, target.id, {
					text: 'self quote',
					renote: makeNote({ id: 'target1', userId: 'author1' }),
				}),
			).rejects.toThrow(/reference itself/);

			// Circular quote chain: target1 <- q1 -> q2 -> target1
			const q1 = makeNote({ id: 'q1', userId: 'author1', renoteId: 'q2' });
			await expect(
				createNoteEdit({
					targetNote: target,
					notesById: {
						q2: { renoteId: 'target1' },
					},
				}).service.edit(author, target.id, { text: 'loop', renote: q1 }),
			).rejects.toThrow(/circular note reference/);

			// Self-reply
			await expect(
				createNoteEdit({ targetNote: target }).service.edit(author, target.id, {
					text: 'self reply',
					reply: makeNote({ id: 'target1', userId: 'author1' }),
				}),
			).rejects.toThrow(/reference itself/);

			// Followers-only self renote quoted into public note is rejected when renote target changes
			await expect(
				createNoteEdit({ targetNote: makeNote({ id: 'targetPub', userId: 'author1', visibility: 'public' }) }).service.edit(author, 'targetPub', {
					text: 'leak followers note',
					renote: makeNote({ id: 'fnote', userId: 'author1', visibility: 'followers' }),
				}),
			).rejects.toThrow(/not public or home/);

			// Editing text with unchanged replyId does NOT walk ancestor chain in notesRepository.findOne
			const deepParent = makeNote({ id: 'parent1', userId: 'other1', replyId: 'ancestor999' });
			const replyTarget = makeNote({ id: 'replyChild', userId: 'author1', replyId: 'parent1', text: 'before' });
			const unchangedEdit = createNoteEdit({
				targetNote: replyTarget,
				notesById: { parent1: deepParent },
			});
			await unchangedEdit.service.edit(author, replyTarget.id, {
				text: 'updated body',
				apMentions: [],
				apHashtags: [],
				apEmojis: [],
			});
			expect(unchangedEdit.findOne).not.toHaveBeenCalled();

			// Remote editor quoting localOnly note
			const remoteEditor = { id: 'remoteEditor', username: 're', host: 'remote.example', isBot: false, isCat: false };
			const remoteTarget = makeNote({ id: 'rtarget', userId: 'remoteEditor', userHost: 'remote.example' });
			await expect(
				createNoteEdit({ targetNote: remoteTarget }).service.edit(
					remoteEditor,
					remoteTarget.id,
					{
						text: 'remote edit quote',
						renote: makeNote({ id: 'lonly', userId: 'localOwner', userHost: null, localOnly: true }),
					},
					false,
					undefined,
					{ skipRolePolicyCheck: true },
				),
			).rejects.toThrow(/local-only note/);
		});
	});

	describe('P1-13: ActivityPubServerService Authorized Fetch', () => {
		async function setupApServer(options: {
			authorizedFetch: boolean;
			blockedHosts?: string[];
		}) {
			const config = createConfig({ authorizedFetch: options.authorizedFetch });
			const meta = createMeta({ blockedHosts: options.blockedHosts ?? [] });
			const utilityService = new UtilityService(config, meta);
			const callerKeypair = await genRsaKeyPair();
			const localUserKeypair = await genRsaKeyPair();

			const localUser = {
				id: 'localUser1',
				username: 'alice',
				usernameLower: 'alice',
				host: null,
				uri: null,
				isSuspended: false,
			};
			const systemActor = {
				id: 'systemActor1',
				username: 'system.actor',
				usernameLower: 'system.actor',
				host: null,
				uri: null,
				isSuspended: false,
			};
			const remoteRequester = {
				id: 'remoteReq1',
				username: 'bob',
				host: 'remote.example',
				uri: 'https://remote.example/users/bob',
				isSuspended: false,
			} as MiRemoteUser;
			const localNote = {
				id: 'note1',
				userId: 'localUser1',
				userHost: null,
				visibility: 'public',
				localOnly: false,
			};

			const apDbResolverService = {
				getAuthUserFromKeyId: vi.fn().mockImplementation(async (keyId: string) => {
					if (keyId === 'https://remote.example/users/bob#main-key') {
						return {
							user: remoteRequester,
							key: { keyId, keyPem: callerKeypair.publicKey },
						};
					}
					if (keyId === 'https://blocked.example/users/eve#main-key') {
						return {
							user: { ...remoteRequester, host: 'blocked.example' },
							key: { keyId, keyPem: callerKeypair.publicKey },
						};
					}
					return null;
				}),
				getAuthUserFromApId: vi.fn().mockResolvedValue(null),
			};

			const serverService = new ActivityPubServerService(
				config,
				meta,
				{
					findOneBy: vi.fn().mockImplementation(async ({ id }: any) => {
						if (id === 'localUser1') return localUser;
						if (id === 'systemActor1') return systemActor;
						return null;
					}),
				} as never,
				{} as never,
				{
					findOneBy: vi.fn().mockImplementation(async ({ id }: any) => id === 'note1' ? localNote : null),
				} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				{} as never,
				utilityService,
				{ isLocalUser: (u: any) => u?.host == null } as never,
				{
					addContext: (obj: any) => ({ '@context': 'https://www.w3.org/ns/activitystreams', ...obj }),
					renderNote: vi.fn().mockResolvedValue({ id: 'https://local.example/notes/note1', type: 'Note', content: 'hi' }),
					renderPerson: vi.fn().mockResolvedValue({ id: 'https://local.example/users/systemActor1', type: 'Application' }),
					renderKey: vi.fn().mockReturnValue({ id: 'https://local.example/users/localUser1#main-key', publicKey: { id: '...', publicKeyPem: localUserKeypair.publicKey } }),
				} as never,
				{} as never,
				{ getUserKeypair: vi.fn().mockResolvedValue(localUserKeypair) } as never,
				{} as never,
				{} as never,
				apDbResolverService as never,
			);

			const fastify = Fastify();
			serverService.createServer(fastify, {}, () => {});
			await fastify.ready();
			cleanups.push(() => fastify.close());

			return { fastify, callerKeypair };
		}

		test('enforces HTTP Signatures on GET when authorizedFetch is true and sets private no-store cache headers', async () => {
			const { fastify, callerKeypair } = await setupApServer({
				authorizedFetch: true,
				blockedHosts: ['blocked.example'],
			});

			// Unsigned note fetch -> 401 (with private, no-store & Vary: Signature so proxy won't cache 401)
			const unsignedNoteRes = await fastify.inject({
				method: 'GET',
				url: '/notes/note1',
				headers: {
					host: 'local.example',
					accept: 'application/activity+json',
				},
			});
			expect(unsignedNoteRes.statusCode).toBe(401);
			expect(unsignedNoteRes.headers['cache-control']).toBe('private, no-store');
			expect(String(unsignedNoteRes.headers.vary)).toContain('Signature');

			// Unsigned missing/regular user fetch -> 401 (prevents enumeration)
			const unsignedMissingUser = await fastify.inject({
				method: 'GET',
				url: '/users/nonexistent',
				headers: {
					host: 'local.example',
					accept: 'application/activity+json',
				},
			});
			expect(unsignedMissingUser.statusCode).toBe(401);
			expect(unsignedMissingUser.headers['cache-control']).toBe('private, no-store');
			expect(String(unsignedMissingUser.headers.vary)).toContain('Signature');

			// Signed request from blocked host -> 403 (with private, no-store & Vary: Signature)
			const blockedSigned = await ApRequestCreator.createSignedGet({
				key: {
					keyId: 'https://blocked.example/users/eve#main-key',
					privateKeyPem: callerKeypair.privateKey,
				},
				url: 'https://local.example/notes/note1',
				additionalHeaders: {},
			});
			const blockedRes = await fastify.inject({
				method: 'GET',
				url: '/notes/note1',
				headers: {
					host: 'local.example',
					accept: 'application/activity+json',
					date: blockedSigned.request.headers.date,
					signature: blockedSigned.signatureHeader,
				},
			});
			expect(blockedRes.statusCode).toBe(403);
			expect(blockedRes.headers['cache-control']).toBe('private, no-store');
			expect(String(blockedRes.headers.vary)).toContain('Signature');

			// Validly signed request from allowed host -> 200 with private, no-store & Vary: Signature
			const validSigned = await ApRequestCreator.createSignedGet({
				key: {
					keyId: 'https://remote.example/users/bob#main-key',
					privateKeyPem: callerKeypair.privateKey,
				},
				url: 'https://local.example/notes/note1',
				additionalHeaders: {},
			});
			const validRes = await fastify.inject({
				method: 'GET',
				url: '/notes/note1',
				headers: {
					host: 'local.example',
					accept: 'application/activity+json',
					date: validSigned.request.headers.date,
					signature: validSigned.signatureHeader,
				},
			});
			expect(validRes.statusCode).toBe(200);
			expect(validRes.headers['cache-control']).toBe('private, no-store');
			expect(String(validRes.headers.vary)).toContain('Signature');

			// System actor & publickey remain reachable without signatures to prevent bootstrap deadlock
			const sysActorRes = await fastify.inject({
				method: 'GET',
				url: '/users/systemActor1',
				headers: {
					host: 'local.example',
					accept: 'application/activity+json',
				},
			});
			expect(sysActorRes.statusCode).toBe(200);

			const pubKeyRes = await fastify.inject({
				method: 'GET',
				url: '/users/localUser1/publickey',
				headers: {
					host: 'local.example',
					accept: 'application/activity+json',
				},
			});
			expect(pubKeyRes.statusCode).toBe(200);
		});

		test('allows unsigned GET when authorizedFetch is false', async () => {
			const { fastify } = await setupApServer({ authorizedFetch: false });
			const res = await fastify.inject({
				method: 'GET',
				url: '/notes/note1',
				headers: {
					host: 'local.example',
					accept: 'application/activity+json',
				},
			});
			expect(res.statusCode).toBe(200);
			expect(res.headers['cache-control']).toBe('public, max-age=180');
		});
	});
});
