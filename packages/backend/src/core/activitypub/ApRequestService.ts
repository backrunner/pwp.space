/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as crypto from 'node:crypto';
import { URL } from 'node:url';
import { promisify } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import { RsaKeyPair } from 'slacc';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import type { MiUser } from '@/models/User.js';
import { UserKeypairService } from '@/core/UserKeypairService.js';
import { UtilityService } from '@/core/UtilityService.js';
import { discardResponseBody, HttpRequestService } from '@/core/HttpRequestService.js';
import { LoggerService } from '@/core/LoggerService.js';
import { bindThis } from '@/decorators.js';
import type Logger from '@/logger.js';
import { validateContentTypeSetAsActivityPub } from '@/core/activitypub/misc/validator.js';
import { assertActivityMatchesUrl, FetchAllowSoftFailMask as FetchAllowSoftFailMask } from '@/core/activitypub/misc/check-against-url.js';
import { assertApUrl } from '@/core/activitypub/misc/assert-ap-url.js';
import { parseUntrustedHtml } from '@/misc/parse-untrusted-html.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { StatusError } from '@/misc/status-error.js';
import type { IObject } from './type.js';

type Request = {
	url: string;
	method: string;
	headers: Record<string, string>;
};

type Signed = {
	request: Request;
	signingString: string;
	signature: string;
	signatureHeader: string;
};

type PrivateKey = {
	privateKeyPem: string;
	keyId: string;
};

export class ApRequestCreator {
	static async createSignedPost(args: { key: PrivateKey, url: string, body: string, digest?: string, additionalHeaders: Record<string, string> }): Promise<Signed> {
		const u = new URL(args.url);
		const digestHeader = args.digest ?? this.createDigest(args.body);

		const request: Request = {
			url: u.href,
			method: 'POST',
			headers: this.#objectAssignWithLcKey({
				'Date': new Date().toUTCString(),
				'Host': u.host,
				'Content-Type': 'application/activity+json',
				'Digest': digestHeader,
			}, args.additionalHeaders),
		};

		const result = await this.#signToRequest(request, args.key, ['(request-target)', 'date', 'host', 'digest']);

		return {
			request,
			signingString: result.signingString,
			signature: result.signature,
			signatureHeader: result.signatureHeader,
		};
	}

	static createDigest(body: string) {
		return `SHA-256=${crypto.createHash('sha256').update(body).digest('base64')}`;
	}

	static async createSignedGet(args: { key: PrivateKey, url: string, additionalHeaders: Record<string, string> }): Promise<Signed> {
		const u = new URL(args.url);

		const request: Request = {
			url: u.href,
			method: 'GET',
			headers: this.#objectAssignWithLcKey({
				'Accept': 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
				'Date': new Date().toUTCString(),
				'Host': new URL(args.url).host,
			}, args.additionalHeaders),
		};

		const result = await this.#signToRequest(request, args.key, ['(request-target)', 'date', 'host']);

		return {
			request,
			signingString: result.signingString,
			signature: result.signature,
			signatureHeader: result.signatureHeader,
		};
	}

	static async #signToRequest(request: Request, key: PrivateKey, includeHeaders: string[]): Promise<Signed> {
		const signingString = this.#genSigningString(request, includeHeaders);
		const sign = promisify(RsaKeyPair.prototype.sign).bind(RsaKeyPair.fromPem(key.privateKeyPem));
		const signature = (await sign(Buffer.from(signingString))).toString('base64');
		const signatureHeader = `keyId="${key.keyId}",algorithm="rsa-sha256",headers="${includeHeaders.join(' ')}",signature="${signature}"`;

		request.headers = this.#objectAssignWithLcKey(request.headers, {
			Signature: signatureHeader,
		});
		// node-fetch will generate this for us. if we keep 'Host', it won't change with redirects!
		delete request.headers['host'];

		return {
			request,
			signingString,
			signature,
			signatureHeader,
		};
	}

	static #genSigningString(request: Request, includeHeaders: string[]): string {
		request.headers = this.#lcObjectKey(request.headers);

		const results: string[] = [];

		for (const key of includeHeaders.map(x => x.toLowerCase())) {
			if (key === '(request-target)') {
				const url = new URL(request.url);
				const query = url.search || (url.href.split('#', 1)[0].endsWith('?') ? '?' : '');
				results.push(`(request-target): ${request.method.toLowerCase()} ${url.pathname}${query}`);
			} else {
				results.push(`${key}: ${request.headers[key]}`);
			}
		}

		return results.join('\n');
	}

	static #lcObjectKey(src: Record<string, string>): Record<string, string> {
		const dst: Record<string, string> = {};
		for (const key of Object.keys(src).filter(x => x !== '__proto__' && typeof src[x] === 'string')) dst[key.toLowerCase()] = src[key];
		return dst;
	}

	static #objectAssignWithLcKey(a: Record<string, string>, b: Record<string, string>): Record<string, string> {
		return Object.assign(this.#lcObjectKey(a), this.#lcObjectKey(b));
	}
}

@Injectable()
export class ApRequestService {
	private logger: Logger;

	constructor(
		@Inject(DI.config)
		private config: Config,

		private userKeypairService: UserKeypairService,
		private httpRequestService: HttpRequestService,
		private loggerService: LoggerService,
		private utilityService: UtilityService,
	) {
		// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
		this.logger = this.loggerService?.getLogger('ap-request'); // なぜか TypeError: Cannot read properties of undefined (reading 'getLogger') と言われる
	}

	@bindThis
	public async signedPost(user: { id: MiUser['id'] }, url: string, object: unknown, digest?: string): Promise<void> {
		assertApUrl(url);

		const body = typeof object === 'string' ? object : JSON.stringify(object);

		const keypair = await this.userKeypairService.getUserKeypair(user.id);

		const req = await ApRequestCreator.createSignedPost({
			key: {
				privateKeyPem: keypair.privateKey,
				keyId: `${this.config.url}/users/${user.id}#main-key`,
			},
			url,
			body,
			digest,
			additionalHeaders: {
			},
		});

		const res = await this.httpRequestService.send(url, {
			method: req.request.method,
			headers: req.request.headers,
			body,
		});
		discardResponseBody(res);
	}

	/**
	 * Get AP object with http-signature
	 * @param user http-signature user
	 * @param url URL to fetch
	 */
	@bindThis
	public async signedGet(url: string, user: { id: MiUser['id'] }, allowSoftfail: FetchAllowSoftFailMask = FetchAllowSoftFailMask.Strict, followAlternate?: boolean): Promise<unknown> {
		assertApUrl(url);

		const _followAlternate = followAlternate ?? true;
		const keypair = await this.userKeypairService.getUserKeypair(user.id);

		const actuallyGet = async (thisUrl: string, redirectsRemaining: number) => {
			assertApUrl(thisUrl);

			if (!this.utilityService.isFederationAllowedUri(thisUrl)) {
				const reason = thisUrl === url ? 'blocked instance' : 'redirected to blocked instance';
				throw new IdentifiableError(
					'09d79f9e-64f1-4316-9cfa-e75c4d091574',
					`cannot fetch AP object ${url}: ${reason} ${this.utilityService.extractDbHost(thisUrl)}`,
				);
			}

			const req = await ApRequestCreator.createSignedGet({
				key: {
					privateKeyPem: keypair.privateKey,
					keyId: `${this.config.url}/users/${user.id}#main-key`,
				},
				url: thisUrl,
				additionalHeaders: {
				},
			});

			const response = await this.httpRequestService.send(thisUrl, {
				method: req.request.method,
				headers: req.request.headers,
			}, {
				throwErrorWhenResponseNotOk: true,
				followRedirects: false,
			});

			if (response.ok) {
				return {
					res: response,
					finalUrl: response.url || thisUrl,
				};
			}

			const location = response.headers.get('location');
			discardResponseBody(response);
			if (!(response.body as { destroyed?: boolean } | null | undefined)?.destroyed) {
				(response.body as { resume?: () => void } | null | undefined)?.resume?.();
			}
			if ([301, 302, 303, 307, 308].includes(response.status) && location) {
				if (redirectsRemaining <= 0) {
					throw new StatusError(`too many redirects from ${url}, stopping at ${thisUrl}`, response.status, response.statusText);
				}

				const nextUrl = new URL(location, thisUrl).href;
				return await actuallyGet(nextUrl, redirectsRemaining - 1);
			}

			throw new StatusError(`request error from ${url} (redirected to ${thisUrl})`, response.status, response.statusText);
		};

		const { res, finalUrl } = await actuallyGet(url, 3);

		//#region リクエスト先がhtmlかつactivity+jsonへのalternate linkタグがあるとき
		const contentType = res.headers.get('content-type');

		if (
			res.ok &&
			(contentType ?? '').split(';')[0].trimEnd().toLowerCase() === 'text/html' &&
			_followAlternate === true
		) {
			const html = await res.text();

			try {
				const document = parseUntrustedHtml(html);

				const alternate = document.querySelector('head > link[rel="alternate"][type="application/activity+json"]');
				if (alternate) {
					const href = alternate.getAttribute('href');
					if (href) {
						const resolvedHref = new URL(href, finalUrl).href;
						const resolvedHost = this.utilityService.punyHost(resolvedHref);
						if (
							this.utilityService.punyHost(url) === resolvedHost
							&& this.utilityService.punyHost(finalUrl) === resolvedHost
						) {
							return await this.signedGet(resolvedHref, user, allowSoftfail, false);
						}
					}
				}
			} catch (_) {
				// something went wrong parsing the HTML, ignore the whole thing
			}
		}
		//#endregion

		try {
			validateContentTypeSetAsActivityPub(res);
		} catch (error) {
			discardResponseBody(res);
			throw error;
		}
		const activity = await res.json() as IObject;

		assertActivityMatchesUrl(url, activity, finalUrl, allowSoftfail);

		return activity;
	}
}
