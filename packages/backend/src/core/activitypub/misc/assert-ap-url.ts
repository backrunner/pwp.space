/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { IdentifiableError } from '@/misc/identifiable-error.js';
import { checkHttps } from '@/misc/check-https.js';

/**
 * Verifies that a provided URL is valid, fragment-free, and uses an acceptable protocol for federation.
 */
export function assertApUrl(rawUrl: string | URL): URL {
	let parsed: URL;
	if (typeof rawUrl === 'string') {
		try {
			parsed = new URL(rawUrl);
		} catch {
			throw new IdentifiableError('0bedd29b-e3bf-4604-af51-d3352e2518af', `invalid AP url ${rawUrl}: not a valid URL`);
		}
	} else {
		parsed = rawUrl;
	}

	if (parsed.hash) {
		throw new IdentifiableError('0bedd29b-e3bf-4604-af51-d3352e2518af', `invalid AP url ${parsed.href}: contains a fragment (#)`);
	}

	if (!checkHttps(parsed.href)) {
		throw new IdentifiableError('0bedd29b-e3bf-4604-af51-d3352e2518af', `invalid AP url ${parsed.href}: unsupported protocol ${parsed.protocol}`);
	}

	return parsed;
}
