/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { resolveClientIp } from '@/misc/resolve-client-ip.js';

function makeRequest(remoteAddress: string, xForwardedFor?: string | string[]) {
	return {
		headers: xForwardedFor != null ? { 'x-forwarded-for': xForwardedFor } : {},
		socket: { remoteAddress } as never,
	};
}

describe('resolveClientIp', () => {
	test('handles trustProxy = false by returning normalized socket IP', () => {
		const req = makeRequest('::ffff:192.0.2.10', '203.0.113.50');
		expect(resolveClientIp(req, false)).toBe('192.0.2.10');
	});

	test('handles trustProxy = true using x-forwarded-for', () => {
		const req = makeRequest('127.0.0.1', '203.0.113.50, 10.0.0.2');
		expect(resolveClientIp(req, true)).toBe('203.0.113.50');
	});

	test('handles trustProxy hop count', () => {
		const req = makeRequest('10.0.0.1', '198.51.100.99, 203.0.113.50, 10.0.0.2');
		expect(resolveClientIp(req, 1)).toBe('10.0.0.2');
		expect(resolveClientIp(req, 2)).toBe('203.0.113.50');
		expect(resolveClientIp(req, 5)).toBe('198.51.100.99');
	});

	test('handles CIDR list and ignores spoofed X-Forwarded-For from untrusted peer', () => {
		const trustProxy = ['10.0.0.0/8', '127.0.0.1/32', '::1/128'];

		// Trusted proxy forwarding real client IP via IPv4-mapped IPv6 socket
		expect(
			resolveClientIp(makeRequest('::ffff:127.0.0.1', '203.0.113.7, 10.1.2.3'), trustProxy),
		).toBe('203.0.113.7');

		// Spoofed header sent directly by untrusted client
		expect(
			resolveClientIp(makeRequest('198.51.100.25', '203.0.113.7, 127.0.0.1'), trustProxy),
		).toBe('198.51.100.25');

		// Spoofed leftmost header added before hitting trusted proxy
		expect(
			resolveClientIp(makeRequest('::ffff:127.0.0.1', '198.51.100.1, 203.0.113.99, 10.0.0.5'), trustProxy),
		).toBe('203.0.113.99');
	});

	test('stops walking on unparseable x-forwarded-for entry', () => {
		const req = makeRequest('127.0.0.1', 'not-an-ip, 203.0.113.8');
		expect(resolveClientIp(req, true)).toBe('203.0.113.8');
	});

	test('supports named special ranges loopback, linklocal, and uniquelocal', () => {
		const trustProxy = ['loopback', 'linklocal', 'uniquelocal'];

		// loopback
		expect(resolveClientIp(makeRequest('127.0.0.1', '203.0.113.10'), trustProxy)).toBe('203.0.113.10');
		expect(resolveClientIp(makeRequest('::1', '203.0.113.11'), trustProxy)).toBe('203.0.113.11');

		// linklocal (IPv4 169.254/16 and IPv6 fe80::/10)
		expect(resolveClientIp(makeRequest('169.254.1.10', '203.0.113.12'), trustProxy)).toBe('203.0.113.12');
		expect(resolveClientIp(makeRequest('fe80::1', '203.0.113.13'), trustProxy)).toBe('203.0.113.13');

		// uniquelocal (IPv4 RFC1918 private + IPv6 ULA fc00::/7)
		expect(resolveClientIp(makeRequest('10.0.0.1', '203.0.113.14, 192.168.1.1, fd12::1'), trustProxy)).toBe('203.0.113.14');
		expect(resolveClientIp(makeRequest('172.16.0.1', '203.0.113.15, fc00::1'), trustProxy)).toBe('203.0.113.15');

		// untrusted public IP is never treated as trusted proxy
		expect(resolveClientIp(makeRequest('198.51.100.77', '203.0.113.16'), trustProxy)).toBe('198.51.100.77');
	});
});
