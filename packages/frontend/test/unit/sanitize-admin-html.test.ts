/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { directives } from '@/directives/index.js';
import { components } from '@/components/index.js';
import { instance } from '@/instance.js';
import { themeManager } from '@/theme.js';
import lightTheme from '@@/themes/_light.json5';
import type { Theme } from '@@/js/theme.js';
import MkVisitorDashboard from '@/components/MkVisitorDashboard.vue';
import MkSignupDialogRules from '@/components/MkSignupDialog.rules.vue';
import AboutOverview from '@/pages/about.overview.vue';

vi.mock('@/utility/misskey-api.js', () => ({
	misskeyApi: vi.fn().mockResolvedValue({
		originalUsersCount: 10,
		originalNotesCount: 20,
	}),
}));

describe('P0-8: sanitize admin-controlled HTML in frontend', () => {
	const xssPayload = '<b>Safe Bold</b><img src="x" onerror="window.__xss=1"><script>window.__xss=2</script><a href="javascript:alert(1)">bad</a>';
	let snapshot: Record<string, unknown>;

	beforeEach(() => {
		themeManager.updateTheme(lightTheme as unknown as Theme);
		snapshot = { ...instance };
		Object.assign(instance, {
			name: '<img src=x onerror=alert(1)>TestInstance',
			description: xssPayload,
			serverRules: [xssPayload],
			federation: 'all',
			disableRegistration: false,
			approvalRequiredForSignup: false,
			tosUrl: null,
			privacyPolicyUrl: null,
			clientOptions: {
				entrancePageStyle: 'classic',
				showTimelineForVisitor: false,
				showActivitiesForVisitor: false,
			},
		});
	});

	afterEach(() => {
		cleanup();
		for (const key of Object.keys(instance)) {
			delete (instance as Record<string, unknown>)[key];
		}
		Object.assign(instance, snapshot);
	});

	function assertSanitizedContainer(container: Element) {
		expect(container.querySelectorAll('script, img[src="x"], [onerror], a[href^="javascript:"]')).toHaveLength(0);
		expect(container.innerHTML).toContain('<b>Safe Bold</b>');
	}

	test('MkVisitorDashboard sanitizes instance.description', () => {
		const { container } = render(MkVisitorDashboard, {
			global: { directives, components },
		});
		assertSanitizedContainer(container);
		expect(container.innerHTML).not.toContain('onerror');
	});

	test('MkSignupDialog.rules sanitizes instance.serverRules', () => {
		const { container } = render(MkSignupDialogRules, {
			global: { directives, components },
		});
		assertSanitizedContainer(container);
		expect(container.innerHTML).not.toContain('onerror');
	});

	test('about.overview sanitizes instance.description, serverRules, and poweredByMisskeyDescription', async () => {
		const { container } = render(AboutOverview, {
			global: { directives, components },
		});
		const folderHeader = container.querySelector<HTMLButtonElement>('[data-testid="folder-header"]');
		expect(folderHeader).not.toBeNull();
		await fireEvent.click(folderHeader!);

		assertSanitizedContainer(container);
		expect(container.textContent).toContain('TestInstance is one of the services powered by the open source platform');
		expect(container.innerHTML).not.toContain('<img src=x onerror');
	});
});
