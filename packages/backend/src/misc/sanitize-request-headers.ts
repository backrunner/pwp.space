/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { IncomingHttpHeaders } from 'node:http';

const SENSITIVE_REQUEST_HEADERS = new Set([
	'authorization',
	'proxy-authorization',
	'cookie',
]);

/**
 * Strip credential-bearing headers before persisting request headers to the database.
 */
export function sanitizeRequestHeaders<
	T extends Record<string, unknown> | IncomingHttpHeaders | null | undefined,
>(headers: T): T extends null | undefined ? null : Record<string, unknown> {
	if (headers == null) {
		return null as T extends null | undefined ? null : Record<string, unknown>;
	}

	const sanitized: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (!SENSITIVE_REQUEST_HEADERS.has(key.toLowerCase())) {
			sanitized[key] = value;
		}
	}

	return sanitized as T extends null | undefined ? null : Record<string, unknown>;
}
