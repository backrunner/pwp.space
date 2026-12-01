/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { sanitizeRequestHeaders } from '@/misc/sanitize-request-headers.js';

describe('sanitizeRequestHeaders', () => {
	test('returns null for null or undefined input', () => {
		expect(sanitizeRequestHeaders(null)).toBeNull();
		expect(sanitizeRequestHeaders(undefined)).toBeNull();
	});

	test('strips authorization, proxy-authorization, and cookie case-insensitively without mutating input', () => {
		const original = {
			Authorization: 'Bearer secret-token',
			'authorization': 'Bearer lower-token',
			'Proxy-Authorization': 'Basic dXNlcjpwYXNz',
			Cookie: 'session=abc123',
			'user-agent': 'MisskeyTest/1.0',
			'x-custom': 'keep-me',
		};

		const sanitized = sanitizeRequestHeaders(original);

		expect(sanitized).toEqual({
			'user-agent': 'MisskeyTest/1.0',
			'x-custom': 'keep-me',
		});
		expect(sanitized).not.toBe(original);
		expect(original.Authorization).toBe('Bearer secret-token');
		expect(original.Cookie).toBe('session=abc123');
	});
});
