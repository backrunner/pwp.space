/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { getJsonSchema } from '@/core/chart/core.js';
import PerUserFollowingChart from '@/core/chart/charts/per-user-following.js';
import { schema } from '@/core/chart/charts/entities/per-user-following.js';
import { CacheService } from '@/core/CacheService.js';
import { RoleService } from '@/core/RoleService.js';

function emptyMetric(length: number) {
	return {
		total: new Array<number>(length).fill(0),
		inc: new Array<number>(length).fill(0),
		dec: new Array<number>(length).fill(0),
	};
}

function emptyChart(length: number) {
	return {
		local: {
			followings: emptyMetric(length),
			followers: emptyMetric(length),
		},
		remote: {
			followings: emptyMetric(length),
			followers: emptyMetric(length),
		},
	};
}

export const meta = {
	tags: ['charts', 'users', 'following'],

	res: getJsonSchema(schema),

	allowGet: true,
	cacheSec: 60 * 60,
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		span: { type: 'string', enum: ['day', 'hour'] },
		limit: { type: 'integer', minimum: 1, maximum: 500, default: 30 },
		offset: { type: 'integer', nullable: true, default: null },
		userId: { type: 'string', format: 'misskey:id' },
	},
	required: ['span', 'userId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		private perUserFollowingChart: PerUserFollowingChart,
		private cacheService: CacheService,
		private roleService: RoleService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const profile = await this.cacheService.userProfileCache.fetch(ps.userId).catch(() => null);
			if (profile == null) {
				return emptyChart(ps.limit);
			}

			const isTargetOrModerator = me != null && (me.id === ps.userId || await this.roleService.isModerator(me));
			let isFollowingPromise: Promise<boolean> | null = null;
			const checkIsFollowing = () => {
				if (me == null) return Promise.resolve(false);
				if (isFollowingPromise == null) {
					isFollowingPromise = this.cacheService.userFollowingsCache.fetch(me.id)
						.then(followings => Object.hasOwn(followings, ps.userId));
				}
				return isFollowingPromise;
			};

			const canViewFollowing =
				profile.followingVisibility === 'public'
				|| isTargetOrModerator
				|| (profile.followingVisibility === 'followers' && await checkIsFollowing());

			const canViewFollowers =
				profile.followersVisibility === 'public'
				|| isTargetOrModerator
				|| (profile.followersVisibility === 'followers' && await checkIsFollowing());

			if (!canViewFollowing && !canViewFollowers) {
				return emptyChart(ps.limit);
			}

			const chart = await this.perUserFollowingChart.getChart(ps.span, ps.limit, ps.offset ? new Date(ps.offset) : null, ps.userId);

			if (!canViewFollowers) {
				chart.local.followers = emptyMetric(ps.limit);
				chart.remote.followers = emptyMetric(ps.limit);
			}

			if (!canViewFollowing) {
				chart.local.followings = emptyMetric(ps.limit);
				chart.remote.followings = emptyMetric(ps.limit);
			}

			return chart;
		});
	}
}
