// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import type { RuntimeManagementClient } from '@pluxel/services/management/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createManagementQueryClient, managementQueryKeys } from '../../src/app/managementQuery'
import { PluginCatalog } from '../../src/app/plugins/catalog/PluginCatalog'
import type { PluginOrganizer } from '../../src/app/plugins/catalog/organizer/PluginOrganizer'
import { buildPluginOverview } from '../../src/app/plugins/pluginOverviewModel'
import { isActiveHotkeyScope } from '../../src/app/workbench/hotkeyScope'
import {
	catalogShortcutItems,
	logViewerShortcutItems,
	pluginDetailShortcutItems,
} from '../../src/app/workbench/shortcuts'
import { RuntimeManagementClientProvider } from '../../src/runtime'
import { controlCatalog, controlNode, controlStatus } from '../fixtures/plugin-controls'
import { prepareReactDom } from '../fixtures/react-dom'

vi.mock('../../src/app/plugins/catalog/organizer/PluginOrganizer', () => ({
	PluginOrganizer: (_props: ComponentProps<typeof PluginOrganizer>) => (
		<div tabIndex={-1} data-testid="catalog-item">
			Catalog Item
		</div>
	),
}))

const roots: Root[] = []

beforeEach(() => {
	prepareReactDom()
	vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
		this: HTMLElement,
	) {
		if (this.dataset.hiddenRect === 'true') {
			return {
				length: 0,
				item: () => null,
				[Symbol.iterator]: function* () {},
			} as DOMRectList
		}
		const rect = new DOMRect(0, 0, 200, 40)
		return {
			0: rect,
			length: 1,
			item: (index: number) => (index === 0 ? rect : null),
			[Symbol.iterator]: function* () {
				yield rect
			},
		} as DOMRectList
	})
})

afterEach(async () => {
	await act(async () => {
		for (const root of roots.splice(0)) root.unmount()
	})
	document.body.replaceChildren()
	window.localStorage.clear()
	vi.restoreAllMocks()
})

describe('hotkeyScope & localized shortcut helpers', () => {
	it('isolates hotkey scopes across declared scopes and FlexLayout panes', () => {
		const catalogScope = document.createElement('div')
		catalogScope.dataset.plxHotkeyScope = 'plugin-catalog'
		const catalogBtn = document.createElement('button')
		catalogScope.appendChild(catalogBtn)

		const logsScope = document.createElement('div')
		logsScope.dataset.plxHotkeyScope = 'log-viewer'
		const logsBtn = document.createElement('button')
		logsScope.appendChild(logsBtn)

		const hiddenScope = document.createElement('div')
		hiddenScope.dataset.plxHotkeyScope = 'hidden'
		hiddenScope.dataset.hiddenRect = 'true'

		document.body.append(catalogScope, logsScope, hiddenScope)

		expect(isActiveHotkeyScope(hiddenScope, hiddenScope)).toBe(false)
		expect(isActiveHotkeyScope(catalogScope, catalogBtn)).toBe(true)
		expect(isActiveHotkeyScope(catalogScope, logsBtn)).toBe(false)
		expect(isActiveHotkeyScope(logsScope, logsBtn)).toBe(true)
		expect(isActiveHotkeyScope(logsScope, catalogBtn)).toBe(false)

		// Sibling FlexLayout tabs without explicit data-plx-hotkey-scope also yield to each other.
		const tabA = document.createElement('div')
		tabA.className = 'flexlayout__tab'
		const scopeA = document.createElement('div')
		const btnA = document.createElement('button')
		scopeA.appendChild(btnA)
		tabA.appendChild(scopeA)

		const tabB = document.createElement('div')
		tabB.className = 'flexlayout__tab'
		const btnB = document.createElement('button')
		tabB.appendChild(btnB)

		document.body.append(tabA, tabB)
		expect(isActiveHotkeyScope(scopeA, btnA)).toBe(true)
		expect(isActiveHotkeyScope(scopeA, btnB)).toBe(false)
	})

	it('returns properly localized shortcut descriptions for zh-CN and en', () => {
		const zhCatalog = catalogShortcutItems('zh-CN')
		const enCatalog = catalogShortcutItems('en')
		expect(zhCatalog.length).toBeGreaterThanOrEqual(9)
		expect(enCatalog.length).toBe(zhCatalog.length)
		expect(enCatalog.every(([, desc]) => !/[\u4e00-\u9fff]/.test(desc))).toBe(true)
		expect(zhCatalog.some(([, desc]) => desc.includes('聚焦搜索'))).toBe(true)
		expect(enCatalog.some(([, desc]) => desc.includes('Focus search'))).toBe(true)

		const enDetail = pluginDetailShortcutItems('en')
		expect(enDetail).toHaveLength(3)
		expect(enDetail.every(([, desc]) => !/[\u4e00-\u9fff]/.test(desc))).toBe(true)

		const zhLogs = logViewerShortcutItems('zh-CN')
		const enLogs = logViewerShortcutItems('en')
		expect(zhLogs.map(([key]) => key)).toEqual(['/', 'Space', 'Esc'])
		expect(enLogs.map(([key]) => key)).toEqual(['/', 'Space', 'Esc'])
		expect(enLogs.every(([, desc]) => !/[\u4e00-\u9fff]/.test(desc))).toBe(true)
	})

	it('scopes PluginCatalog window hotkeys so sibling panes are never hijacked', async () => {
		const queryClient = createManagementQueryClient()
		const node = controlNode('DemoPlugin')
		const snapshot = controlCatalog([controlStatus(node)])
		queryClient.setQueryData(managementQueryKeys.pluginOverview(), buildPluginOverview(snapshot))
		const client = {
			catalog: { updateLayout: vi.fn() },
			plugins: {},
			policy: {},
		} as unknown as RuntimeManagementClient

		const container = document.body.appendChild(document.createElement('div'))
		const root = createRoot(container)
		roots.push(root)
		await act(async () => {
			root.render(
				<MantineProvider env="test">
					<RuntimeManagementClientProvider client={client}>
						<QueryClientProvider client={queryClient}>
							<div data-plx-hotkey-scope="log-viewer">
								<div tabIndex={-1} data-testid="logs-pane-focus">
									Logs Pane
								</div>
							</div>
							<PluginCatalog />
						</QueryClientProvider>
					</RuntimeManagementClientProvider>
				</MantineProvider>,
			)
		})

		const catalogWrapper = container.querySelector<HTMLElement>(
			'[data-plx-hotkey-scope="plugin-catalog"]',
		)
		expect(catalogWrapper).not.toBeNull()
		const searchInput = container.querySelector<HTMLInputElement>('.plx-pluginCatalog input')!
		expect(searchInput).not.toBeNull()
		const logsFocus = container.querySelector<HTMLElement>('[data-testid="logs-pane-focus"]')!
		const catalogItem = container.querySelector<HTMLElement>('[data-testid="catalog-item"]')!

		// Focus in sibling log-viewer scope: `/` and `?` and `Ctrl+F` must NOT hijack focus or open catalog help.
		await act(async () => logsFocus.focus())
		await act(async () => {
			logsFocus.dispatchEvent(
				new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }),
			)
		})
		expect(document.activeElement).toBe(logsFocus)

		await act(async () => {
			logsFocus.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }),
			)
		})
		expect(document.activeElement).toBe(logsFocus)

		await act(async () => {
			logsFocus.dispatchEvent(
				new KeyboardEvent('keydown', { key: '?', bubbles: true, cancelable: true }),
			)
		})
		expect(document.querySelector('[role="dialog"]')).toBeNull()

		// Focus inside PluginCatalog: `/` focuses search input and `?` opens help modal.
		await act(async () => catalogItem.focus())
		await act(async () => {
			catalogItem.dispatchEvent(
				new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }),
			)
		})
		expect(document.activeElement).toBe(searchInput)

		await act(async () => catalogItem.focus())
		await act(async () => {
			catalogItem.dispatchEvent(
				new KeyboardEvent('keydown', { key: '?', bubbles: true, cancelable: true }),
			)
		})
		await act(async () => {
			await vi.waitUntil(() => document.querySelector('[role="dialog"]') !== null)
		})
		expect(document.querySelector('[role="dialog"]')).not.toBeNull()

		// Pressing Escape closes the opened help modal even when focus moved into the modal portal.
		const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
		await act(async () => {
			dialog.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
			)
		})
		await act(async () => {
			await vi.waitUntil(() => document.querySelector('[role="dialog"]') === null)
		})
	})
})
