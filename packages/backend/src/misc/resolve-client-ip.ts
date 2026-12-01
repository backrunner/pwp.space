/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as http from 'node:http';
import ipaddr from 'ipaddr.js';
import type { Config } from '@/config.js';

type TrustMatcher = (ip: string, hop: number) => boolean;

function normalizeIp(raw: string | undefined | null): string | null {
	if (!raw) return null;
	const trimmed = raw.trim();
	if (!trimmed || !ipaddr.isValid(trimmed)) return null;
	return ipaddr.process(trimmed).toString();
}

function parseForwardedFor(header: string | string[] | undefined): string[] {
	if (header == null) return [];
	const raw = Array.isArray(header) ? header.join(',') : header;
	return raw.split(',').map(part => part.trim()).filter(Boolean);
}

function buildTrustMatcher(trustProxy: NonNullable<Config['trustProxy']> | number): TrustMatcher {
	if (typeof trustProxy === 'function') {
		return trustProxy;
	}

	if (typeof trustProxy === 'boolean') {
		return () => trustProxy;
	}

	if (typeof trustProxy === 'number') {
		return (_ip, hop) => hop < trustProxy;
	}

	const entries = (typeof trustProxy === 'string'
		? trustProxy.split(',').map(s => s.trim()).filter(Boolean)
		: trustProxy);

	const cidrs: Array<[ipaddr.IPv4 | ipaddr.IPv6, number]> = [];
	const exactIps = new Set<string>();
	const specialRanges = new Set<string>();

	for (const entry of entries) {
		const lower = entry.toLowerCase();
		if (lower === 'loopback') {
			specialRanges.add('loopback');
			continue;
		}
		if (lower === 'linklocal') {
			specialRanges.add('linkLocal');
			continue;
		}
		if (lower === 'uniquelocal') {
			specialRanges.add('uniqueLocal');
			specialRanges.add('private');
			continue;
		}
		if (entry.includes('/')) {
			try {
				cidrs.push(ipaddr.parseCIDR(entry));
			} catch {
				// Ignore malformed entry
			}
			continue;
		}
		const normalized = normalizeIp(entry);
		if (normalized) {
			exactIps.add(normalized);
		}
	}

	return (ip: string): boolean => {
		const normalized = normalizeIp(ip);
		if (!normalized) return false;
		if (exactIps.has(normalized)) return true;

		const parsed = ipaddr.process(normalized);
		if (specialRanges.has(parsed.range())) return true;

		for (const cidr of cidrs) {
			if (cidr[0].kind() === parsed.kind() && parsed.match(cidr)) {
				return true;
			}
		}
		return false;
	};
}

/**
 * Resolve the client IP address from an incoming Node HTTP request using Fastify's `trustProxy` rules.
 */
export function resolveClientIp(
	request: Pick<http.IncomingMessage, 'headers' | 'socket'>,
	trustProxy: Config['trustProxy'] | number,
): string {
	const remoteAddress = normalizeIp(request.socket?.remoteAddress) ?? '';
	if (!remoteAddress) return '';

	const isTrusted = buildTrustMatcher(trustProxy);
	if (!isTrusted(remoteAddress, 0)) {
		return remoteAddress;
	}

	const forwarded = parseForwardedFor(request.headers['x-forwarded-for']);
	if (forwarded.length === 0) {
		return remoteAddress;
	}

	let clientIp = remoteAddress;
	let hop = 1;
	for (let i = forwarded.length - 1; i >= 0; i--) {
		const candidate = normalizeIp(forwarded[i]);
		if (!candidate) {
			// Stop at unparseable / spoofed entry so a forged leftmost entry is ignored.
			break;
		}
		clientIp = candidate;
		if (!isTrusted(candidate, hop)) {
			break;
		}
		hop++;
	}

	return clientIp;
}
