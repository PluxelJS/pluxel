// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import type { PluginNodeAddress } from '@pluxel/core'
import type {
	PluginControlBatchResult,
	PluginStatePolicy,
	PluginStatusSnapshot,
	RuntimeManagementClient,
} from '@pluxel/services/management/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, forwardRef, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginCatalogFilterPreset } from '../../src/app/constants'
import { createManagementQueryClient, managementQueryKeys } from '../../src/app/managementQuery'
import { buildPluginOverview } from '../../src/app/plugins/pluginOverviewModel'
import { RuntimeManagementClientProvider } from '../../src/runtime'
import { buildPluginLogsHref } from '../../src/workbench/paths'
import { prepareNativeWorkbenchDom } from '../fixtures/native-workbench'
import {
	appliedControl,
	controlCatalog,
	controlNode,
	controlStatus,
	rejectedControl,
} from '../fixtures/plugin-controls'

const mocks = vi.hoisted(() => ({
	notifyAndRecord: vi.fn(),
}))

vi.mock('../../src/app/notifications/notifyBridge', () => ({
	notifyAndRecord: mocks.notifyAndRecord,
}))

vi.mock('../../src/app/router/RouterLinkAdapter', () => ({
	RouterLinkAdapter: forwardRef<
		HTMLAnchorElement,
		{ to: string; children: ReactNode; className?: string }
	>(({ to, children, ...rest }, ref) => (
		<a ref={ref} href={to} {...rest}>
			{children}
		</a>
	)),
}))

const { PluginsOperationsView, mapPresetToOpsFilter } =
	await import('../../src/app/router/routes/_workbench.plugins.index')
const { default: classes } =
	await import('../../src/app/router/routes/_workbench.plugins.index.module.css')

function makePlugin(
	exportName: string,
	override: Partial<PluginStatusSnapshot> & {
		packageName?: string
		sourceEntry?: { sourceSpace: string; path: string }
	} = {},
): PluginStatusSnapshot {
	const { packageName, sourceEntry, ...rest } = override
	const address: PluginNodeAddress = sourceEntry
		? {
				definition: {
					entry: {
						kind: 'source-entry',
						sourceSpace: sourceEntry.sourceSpace,
						path: sourceEntry.path,
					},
					exportName,
				},
				variant: 'default',
			}
		: {
				definition: {
					entry: {
						kind: 'package-root',
						packageName: packageName ?? `@fixture/${exportName.toLowerCase()}`,
					},
					exportName,
				},
				variant: 'default',
			}
	const base = controlStatus(address)
	return {
		...base,
		route: `v1/${exportName.toLowerCase()}`,
		...rest,
	}
}

const roots: Root[] = []

beforeAll(() => {
	prepareNativeWorkbenchDom()
})

beforeEach(() => {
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
	mocks.notifyAndRecord.mockReset()
	vi.restoreAllMocks()
})

async function renderView(options: {
	plugins: PluginStatusSnapshot[]
	initialFilter?: PluginCatalogFilterPreset
	managedRevision?: string
	policyReadonly?: boolean
	policySelections?: PluginStatePolicy['selections']
	applyLifecycleCommands?: (
		commands: readonly { address: PluginNodeAddress; command: 'start' | 'stop' | 'restart' }[],
	) => Promise<PluginControlBatchResult>
	setAutoStart?: (
		actions: readonly { address: PluginNodeAddress; autoStart: boolean }[],
		opts?: { expectedManagedRevision?: string },
	) => Promise<PluginControlBatchResult>
}) {
	const baseCatalog = controlCatalog(options.plugins, options.managedRevision)
	const catalog = {
		...baseCatalog,
		statePolicy: {
			...baseCatalog.statePolicy,
			...(options.policyReadonly !== undefined ? { readonly: options.policyReadonly } : {}),
			...(options.policySelections ? { selections: options.policySelections } : {}),
		},
	}
	const applyLifecycleCommands = vi.fn(
		options.applyLifecycleCommands ??
			(async (commands) => ({
				ok: true as const,
				status: 'applied' as const,
				results: commands.map((item) => appliedControl(item.address)),
			})),
	)
	const setAutoStart = vi.fn(
		options.setAutoStart ??
			(async (actions) => ({
				ok: true as const,
				status: 'applied' as const,
				results: actions.map((item) => appliedControl(item.address)),
			})),
	)
	const client = {
		catalog: { snapshot: vi.fn(async () => catalog) },
		plugins: { applyLifecycleCommands, setAutoStart },
	} as unknown as RuntimeManagementClient
	const queryClient = createManagementQueryClient()
	queryClient.setQueryData(managementQueryKeys.pluginOverview(), buildPluginOverview(catalog))

	const container = document.createElement('div')
	document.body.appendChild(container)
	const root = createRoot(container)
	roots.push(root)

	await act(async () => {
		root.render(
			<RuntimeManagementClientProvider client={client}>
				<QueryClientProvider client={queryClient}>
					<MantineProvider env="test">
						<PluginsOperationsView initialFilter={options.initialFilter} />
					</MantineProvider>
				</QueryClientProvider>
			</RuntimeManagementClientProvider>,
		)
	})

	return { container, applyLifecycleCommands, setAutoStart, root, queryClient, client }
}

function setInputValue(input: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
	setter?.call(input, value)
	input.dispatchEvent(new Event('input', { bubbles: true }))
	input.dispatchEvent(new Event('change', { bubbles: true }))
}

function bodyRows(container: HTMLElement): HTMLTableRowElement[] {
	return [...container.querySelectorAll<HTMLTableRowElement>('tbody tr')]
}

function rowNames(container: HTMLElement): string[] {
	return bodyRows(container).map((row) => row.querySelector('a')?.textContent ?? '')
}

async function openColumnFilter(container: HTMLElement, columnName: string) {
	const trigger = container.querySelector<HTMLButtonElement>(
		`button[aria-label="筛选${columnName}"]`,
	)!
	expect(trigger).not.toBeNull()
	await act(async () => {
		trigger.click()
	})
	return trigger
}

async function clickPopoverOption(label: string) {
	const option = [
		...document.body.querySelectorAll<HTMLButtonElement>(`.${classes.filterOption}`),
	].find((button) => button.textContent?.includes(label))!
	expect(option).toBeDefined()
	await act(async () => {
		option.click()
	})
}

describe('PluginsOperationsView (/plugins operations table)', () => {
	it('maps catalog filter presets cleanly into table status filters', () => {
		expect(mapPresetToOpsFilter(undefined)).toBe('all')
		expect(mapPresetToOpsFilter('all')).toBe('all')
		expect(mapPresetToOpsFilter('running')).toBe('running')
		expect(mapPresetToOpsFilter('stopped')).toBe('stopped')
		expect(mapPresetToOpsFilter('attention')).toBe('attention')
		expect(mapPresetToOpsFilter('unavailable')).toBe('attention')
	})

	it('uses a pinned header/toolbar layout with an internal scrollable table container (no outer ScrollArea)', async () => {
		const alpha = makePlugin('AlphaPlugin', { lifecycleState: 'running' })
		const { container } = await renderView({ plugins: [alpha] })

		const page = container.querySelector<HTMLElement>(`.${classes.page}`)!
		expect(page).not.toBeNull()
		expect(page.dataset.plxHotkeyScope).toBe('plugins-ops')
		expect(container.querySelector('.mantine-ScrollArea-root')).toBeNull()

		const header = page.querySelector<HTMLElement>(`.${classes.header}`)
		const toolbar = page.querySelector<HTMLElement>(`.${classes.toolbar}`)
		const surface = page.querySelector<HTMLElement>(`.${classes.tableSurface}`)
		const scroll = surface?.querySelector<HTMLElement>(`.${classes.tableScroll}`)
		const table = scroll?.querySelector('table')

		expect(header?.parentElement).toBe(page)
		expect(toolbar?.parentElement).toBe(page)
		expect(surface?.parentElement).toBe(page)
		expect(scroll).not.toBeNull()
		expect(table).not.toBeNull()
		expect(table?.classList.contains(classes.table)).toBe(true)
	})

	it('sorts rows with attention-first default order and cycles plugin column sort asc -> desc -> default', async () => {
		const zeta = makePlugin('ZetaPlugin', {
			lifecycleState: 'running',
			desiredState: 'running',
		})
		const alpha = makePlugin('AlphaPlugin', {
			lifecycleState: 'stopped',
			desiredState: 'stopped',
			autoStart: false,
		})
		const middle = makePlugin('MiddlePlugin', {
			lifecycleState: 'running',
			desiredState: 'running',
		})
		const broken = makePlugin('BrokenPlugin', {
			lifecycleState: 'stopped',
			desiredState: 'running',
			issues: [{ id: '1', code: 'start-failed', message: 'crash' }] as never,
		})

		const { container } = await renderView({ plugins: [zeta, alpha, middle, broken] })

		// Default order: attention first, then running alphabetically, then stopped alphabetically
		expect(rowNames(container)).toEqual([
			'BrokenPlugin',
			'MiddlePlugin',
			'ZetaPlugin',
			'AlphaPlugin',
		])

		const pluginSortBtn = [
			...container.querySelectorAll<HTMLButtonElement>(`.${classes.thSortBtn}`),
		].find((button) => button.textContent?.includes('插件'))!
		const pluginTh = pluginSortBtn.closest('th')!
		expect(pluginTh.getAttribute('aria-sort')).toBe('none')

		// Ascending
		await act(async () => {
			pluginSortBtn.click()
		})
		expect(pluginTh.getAttribute('aria-sort')).toBe('ascending')
		expect(rowNames(container)).toEqual([
			'AlphaPlugin',
			'BrokenPlugin',
			'MiddlePlugin',
			'ZetaPlugin',
		])

		// Descending
		await act(async () => {
			pluginSortBtn.click()
		})
		expect(pluginTh.getAttribute('aria-sort')).toBe('descending')
		expect(rowNames(container)).toEqual([
			'ZetaPlugin',
			'MiddlePlugin',
			'BrokenPlugin',
			'AlphaPlugin',
		])

		// Back to default (attention first)
		await act(async () => {
			pluginSortBtn.click()
		})
		expect(pluginTh.getAttribute('aria-sort')).toBe('none')
		expect(rowNames(container)).toEqual([
			'BrokenPlugin',
			'MiddlePlugin',
			'ZetaPlugin',
			'AlphaPlugin',
		])
	})

	it('filters via Status, Auto-start/Policy, and Source/Execution column popovers, active filter chips, and Clear filters', async () => {
		const alpha = makePlugin('AlphaPlugin', {
			packageName: '@acme/alpha',
			lifecycleState: 'running',
			desiredState: 'running',
			autoStart: true,
			execution: {
				kind: 'vite',
				origin: 'source',
				artifact: { kind: 'source-module' },
				update: { kind: 'definition-hmr' },
			},
		})
		const beta = makePlugin('BetaPlugin', {
			sourceEntry: { sourceSpace: 'workspace', path: 'src/beta.ts' },
			lifecycleState: 'stopped',
			desiredState: 'stopped',
			autoStart: false,
			execution: {
				kind: 'native',
				origin: 'fixed',
				artifact: { kind: 'built-module' },
				update: { kind: 'next-start' },
			},
		})
		const broken = makePlugin('BrokenPlugin', {
			packageName: '@acme/broken',
			lifecycleState: 'stopped',
			desiredState: 'running',
			autoStart: true,
			issues: [{ id: '1', code: 'start-failed', message: 'port 8080 in use' }] as never,
		})

		const { container } = await renderView({
			plugins: [alpha, beta, broken],
			policySelections: [
				{
					target: { field: 'autoStart', node: alpha.address },
					mode: 'declared-first',
					source: 'saved',
					shadowed: false,
				},
				{
					target: { field: 'autoStart', node: beta.address },
					mode: 'declared-first',
					source: 'declared',
					shadowed: false,
				},
			],
		})

		expect(bodyRows(container)).toHaveLength(3)
		expect(container.textContent).toContain('显示 3 / 3')

		// Detail link, logs link, and blocking attention reason
		const alphaLink = container.querySelector<HTMLAnchorElement>(
			`a[href="/plugins/${alpha.route}"]`,
		)
		expect(alphaLink?.textContent).toBe('AlphaPlugin')
		expect(
			container.querySelector<HTMLAnchorElement>(`a[href="${buildPluginLogsHref(alpha.address)}"]`),
		).not.toBeNull()
		expect(container.textContent).toContain('port 8080 in use')

		// Status column popover -> Running
		const statusTrigger = await openColumnFilter(container, '状态')
		await clickPopoverOption('运行中')
		expect(rowNames(container)).toEqual(['AlphaPlugin'])
		expect(statusTrigger.dataset.active).toBe('true')
		expect(container.textContent).toContain('显示 1 / 3')
		expect(container.querySelector(`.${classes.activeFiltersBar}`)?.textContent).toContain(
			'状态: 运行中',
		)

		// Remove Status chip via ×
		const removeChipBtn = container.querySelector<HTMLButtonElement>(`.${classes.chipRemove}`)!
		await act(async () => {
			removeChipBtn.click()
		})
		expect(bodyRows(container)).toHaveLength(3)
		expect(statusTrigger.dataset.active).toBeUndefined()

		// Quick Attention pill toggle
		const attentionPill = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
			(button) => button.textContent?.includes('需关注') && button.getAttribute('aria-pressed'),
		)!
		await act(async () => {
			attentionPill.click()
		})
		expect(rowNames(container)).toEqual(['BrokenPlugin'])
		expect(attentionPill.getAttribute('aria-pressed')).toBe('true')
		await act(async () => {
			attentionPill.click()
		})
		expect(bodyRows(container)).toHaveLength(3)

		// Auto-start column popover -> Enabled + Saved override
		const autoStartTrigger = await openColumnFilter(container, '自动启动')
		await clickPopoverOption('已开启')
		expect(rowNames(container)).toEqual(['BrokenPlugin', 'AlphaPlugin'])
		await clickPopoverOption('已保存覆写')
		expect(rowNames(container)).toEqual(['AlphaPlugin'])
		expect(autoStartTrigger.dataset.active).toBe('true')

		// Close auto-start popover & click Clear filters
		await act(async () => {
			autoStartTrigger.click()
		})
		const clearFiltersBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
			b.textContent?.includes('清除筛选'),
		)!
		await act(async () => {
			clearFiltersBtn.click()
		})
		expect(bodyRows(container)).toHaveLength(3)
		expect(container.querySelector(`.${classes.activeFiltersBar}`)).toBeNull()

		// Source column popover -> Source entry + Execution mode (下次启动)
		const sourceTrigger = await openColumnFilter(container, '来源')
		await clickPopoverOption('源码')
		expect(rowNames(container)).toEqual(['BetaPlugin'])
		await clickPopoverOption('全部来源类型')
		await clickPopoverOption('定义 HMR')
		expect(rowNames(container)).toEqual(['AlphaPlugin'])
		expect(sourceTrigger.dataset.active).toBe('true')

		// Clear filters, then search by source path & empty state & input clear
		const clearFiltersBtn2 = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
			(b) => b.textContent?.includes('清除筛选'),
		)!
		await act(async () => {
			clearFiltersBtn2.click()
		})
		const searchInput = container.querySelector<HTMLInputElement>('input[placeholder]')!
		await act(async () => {
			setInputValue(searchInput, 'src/beta.ts')
		})
		expect(rowNames(container)).toEqual(['BetaPlugin'])

		await act(async () => {
			setInputValue(searchInput, 'does-not-exist')
		})
		expect(bodyRows(container)).toHaveLength(1)
		expect(container.textContent).toContain('没有匹配的插件')

		const clearBtn = container.querySelector<HTMLButtonElement>('button.plx-inputClear')!
		await act(async () => {
			clearBtn.click()
		})
		expect(bodyRows(container)).toHaveLength(3)
	})

	it('syncs initialFilter from URL search preset into the active Status column filter', async () => {
		const healthy = makePlugin('HealthyPlugin', { lifecycleState: 'running' })
		const failing = makePlugin('FailingPlugin', {
			lifecycleState: 'stopped',
			desiredState: 'running',
			issues: [{ id: '2', code: 'dependency-blocked', message: 'missing db' }] as never,
		})

		const { container } = await renderView({
			plugins: [healthy, failing],
			initialFilter: 'attention',
		})

		const statusTrigger = container.querySelector<HTMLButtonElement>(
			'button[aria-label="筛选状态"]',
		)!
		expect(statusTrigger.dataset.active).toBe('true')
		expect(container.querySelector(`.${classes.activeFiltersBar}`)?.textContent).toContain(
			'状态: 需关注',
		)
		expect(rowNames(container)).toEqual(['FailingPlugin'])
	})

	it('scopes `/` and `Escape` hotkeys via data-plx-hotkey-scope without stealing focus from other panes', async () => {
		const alpha = makePlugin('AlphaPlugin', { lifecycleState: 'running' })
		const beta = makePlugin('BetaPlugin', {
			lifecycleState: 'stopped',
			desiredState: 'stopped',
			autoStart: false,
		})

		const { container } = await renderView({ plugins: [alpha, beta] })
		const searchInput = container.querySelector<HTMLInputElement>('input[placeholder]')!

		// Focus inside another hotkey scope -> `/` must NOT steal focus
		const otherScope = document.createElement('div')
		otherScope.dataset.plxHotkeyScope = 'log-viewer'
		const otherButton = document.createElement('button')
		otherScope.appendChild(otherButton)
		document.body.appendChild(otherScope)
		otherButton.focus()

		await act(async () => {
			otherButton.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }))
		})
		expect(document.activeElement).toBe(otherButton)

		// Focus inside plugins-ops scope -> `/` focuses search input
		const page = container.querySelector<HTMLElement>(`.${classes.page}`)!
		page.tabIndex = -1
		page.focus()
		await act(async () => {
			page.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }))
		})
		expect(document.activeElement).toBe(searchInput)

		// Set search, apply a column filter, and select a row -> Escape clears selection first, then search & filters
		await act(async () => {
			setInputValue(searchInput, 'Alpha')
		})
		await openColumnFilter(container, '状态')
		await clickPopoverOption('运行中')
		const rowCheckbox = container.querySelector<HTMLInputElement>(
			`tbody input[type="checkbox"][aria-label="${alpha.displayName}"]`,
		)!
		await act(async () => {
			rowCheckbox.click()
		})
		expect(container.textContent).toContain('已选 1 项')
		expect(rowNames(container)).toEqual(['AlphaPlugin'])

		// First Escape clears selection only
		await act(async () => {
			page.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
		})
		expect(container.textContent).not.toContain('已选 1 项')
		expect(searchInput.value).toBe('Alpha')
		expect(rowNames(container)).toEqual(['AlphaPlugin'])

		// Second Escape clears search and active column filters
		await act(async () => {
			page.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
		})
		expect(searchInput.value).toBe('')
		expect(container.querySelector(`.${classes.activeFiltersBar}`)).toBeNull()
		expect(bodyRows(container)).toHaveLength(2)
	})

	it('supports multi-select, select-all visible, and executes batch start/restart/stop commands', async () => {
		const p1 = makePlugin('OnePlugin', {
			lifecycleState: 'stopped',
			desiredState: 'stopped',
			autoStart: false,
		})
		const p2 = makePlugin('TwoPlugin', {
			lifecycleState: 'running',
			desiredState: 'running',
			autoStart: true,
		})

		const { container, applyLifecycleCommands } = await renderView({ plugins: [p1, p2] })

		// Select all visible via header checkbox
		const selectAll = container.querySelector<HTMLInputElement>('thead input[type="checkbox"]')!
		await act(async () => {
			selectAll.click()
		})
		expect(container.textContent).toContain('已选 2 项')

		// Trigger batch restart
		const restartBtn = [...container.querySelectorAll('button')].find((b) =>
			b.textContent?.includes('批量重启'),
		)!
		await act(async () => {
			restartBtn.click()
		})

		expect(applyLifecycleCommands).toHaveBeenCalledTimes(1)
		expect(applyLifecycleCommands).toHaveBeenCalledWith([
			{ address: p1.address, command: 'restart' },
			{ address: p2.address, command: 'restart' },
		])
		expect(mocks.notifyAndRecord).toHaveBeenCalledWith(expect.objectContaining({ color: 'teal' }))
		// Selection cleared after successful batch
		expect(container.textContent).not.toContain('已选 2 项')

		// Select only OnePlugin and trigger batch stop
		const rowCheckbox = container.querySelector<HTMLInputElement>(
			`tbody input[type="checkbox"][aria-label="${p1.displayName}"]`,
		)!
		await act(async () => {
			rowCheckbox.click()
		})
		expect(container.textContent).toContain('已选 1 项')

		const stopBtn = [...container.querySelectorAll('button')].find((b) =>
			b.textContent?.includes('批量停止'),
		)!
		await act(async () => {
			stopBtn.click()
		})
		expect(applyLifecycleCommands).toHaveBeenLastCalledWith([
			{ address: p1.address, command: 'stop' },
		])
	})

	it('reports batch failures via notifyAndRecord and keeps selection for retry', async () => {
		const failingAddr = controlNode('RejectedPlugin')
		const p = {
			...controlStatus(failingAddr),
			route: 'v1/rejected',
			lifecycleState: 'stopped' as const,
			desiredState: 'stopped' as const,
			autoStart: false,
		}

		const { container } = await renderView({
			plugins: [p],
			applyLifecycleCommands: async () => ({
				ok: false,
				status: 'rejected',
				results: [rejectedControl('graph_rejected', failingAddr)],
			}),
		})

		const rowCheckbox = container.querySelector<HTMLInputElement>(
			`tbody input[type="checkbox"][aria-label="${p.displayName}"]`,
		)!
		await act(async () => {
			rowCheckbox.click()
		})
		const startBtn = [...container.querySelectorAll('button')].find((b) =>
			b.textContent?.includes('批量启动'),
		)!
		await act(async () => {
			startBtn.click()
		})

		expect(mocks.notifyAndRecord).toHaveBeenCalledWith(
			expect.objectContaining({
				color: 'red',
				message: expect.stringContaining('graph_rejected'),
			}),
		)
		// Selection preserved on failure
		expect(container.textContent).toContain('已选 1 项')
	})

	it('triggers Start auto-start for stopped auto-start plugins and guards start/restart on unavailable plugins', async () => {
		const autoStopped = makePlugin('AutoStoppedPlugin', {
			lifecycleState: 'stopped',
			desiredState: 'stopped',
			autoStart: true,
			availability: 'available',
		})
		const unavailable = makePlugin('UnavailablePlugin', {
			lifecycleState: 'stopped',
			desiredState: 'running',
			autoStart: true,
			availability: 'unavailable',
		})

		const { container, applyLifecycleCommands } = await renderView({
			plugins: [autoStopped, unavailable],
		})

		// Start auto-start button should target only available stopped auto-start plugins
		const startAutoBtn = [...container.querySelectorAll('button')].find((b) =>
			b.textContent?.includes('启动自启未运行 (1)'),
		)!
		expect(startAutoBtn).toBeDefined()
		await act(async () => {
			startAutoBtn.click()
		})
		expect(applyLifecycleCommands).toHaveBeenCalledWith([
			{ address: autoStopped.address, command: 'start' },
		])

		// Selecting only unavailable plugin disables Start & Restart, keeps Stop enabled, and Clear hides bar
		const unavailCheckbox = container.querySelector<HTMLInputElement>(
			`tbody input[type="checkbox"][aria-label="${unavailable.displayName}"]`,
		)!
		await act(async () => {
			unavailCheckbox.click()
		})
		const startBtn = [...container.querySelectorAll('button')].find((b) =>
			b.textContent?.includes('批量启动'),
		)!
		const restartBtn = [...container.querySelectorAll('button')].find((b) =>
			b.textContent?.includes('批量重启'),
		)!
		const stopBtn = [...container.querySelectorAll('button')].find((b) =>
			b.textContent?.includes('批量停止'),
		)!
		const clearBtn = [...container.querySelectorAll('button')].find((b) =>
			b.textContent?.includes('清空选择'),
		)!
		expect(startBtn.disabled).toBe(true)
		expect(restartBtn.disabled).toBe(true)
		expect(stopBtn.disabled).toBe(false)

		await act(async () => {
			clearBtn.click()
		})
		expect(container.textContent).not.toContain('已选 1 项')
	})

	it('toggles inline row auto-start Switch with expected managedRevision and notifies on success/failure', async () => {
		const alpha = makePlugin('AlphaPlugin', {
			lifecycleState: 'running',
			desiredState: 'running',
			autoStart: false,
		})
		const { container, setAutoStart } = await renderView({
			plugins: [alpha],
			managedRevision: 'policy:rev:42',
		})

		const switchInput = container.querySelector<HTMLInputElement>(
			'input[role="switch"][aria-label="切换 AlphaPlugin 自动启动"]',
		)!
		expect(switchInput).not.toBeNull()
		expect(switchInput.checked).toBe(false)
		expect(switchInput.disabled).toBe(false)
		expect(switchInput.closest('td')?.textContent).toContain('已关闭')

		await act(async () => {
			switchInput.click()
		})

		expect(setAutoStart).toHaveBeenCalledTimes(1)
		expect(setAutoStart).toHaveBeenCalledWith([{ address: alpha.address, autoStart: true }], {
			expectedManagedRevision: 'policy:rev:42',
		})
		expect(mocks.notifyAndRecord).toHaveBeenCalledWith(
			expect.objectContaining({
				title: '已开启自动启动',
				color: 'teal',
			}),
		)

		// Failure path reports via describePluginControlBatchFailure
		mocks.notifyAndRecord.mockReset()
		setAutoStart.mockResolvedValueOnce({
			ok: false,
			status: 'rejected',
			results: [rejectedControl('revision_conflict', alpha.address)],
		})
		await act(async () => {
			switchInput.click()
		})
		expect(mocks.notifyAndRecord).toHaveBeenCalledWith(
			expect.objectContaining({
				color: 'red',
				message: expect.stringContaining('revision_conflict'),
			}),
		)
	})

	it('disables inline row auto-start Switch and exposes read-only tooltip when policy cannot be written', async () => {
		const declaredPlugin = makePlugin('DeclaredPlugin', {
			lifecycleState: 'running',
			desiredState: 'running',
			autoStart: true,
		})
		const { container, setAutoStart } = await renderView({
			plugins: [declaredPlugin],
			policySelections: [
				{
					target: { field: 'autoStart', node: declaredPlugin.address },
					mode: 'declared-first',
					source: 'declared',
					shadowed: false,
				},
			],
		})

		const switchInput = container.querySelector<HTMLInputElement>(
			'input[role="switch"][aria-label="切换 DeclaredPlugin 自动启动"]',
		)!
		expect(switchInput).not.toBeNull()
		expect(switchInput.checked).toBe(true)
		expect(switchInput.disabled).toBe(true)
		expect(switchInput.closest('td')?.textContent).toContain('已开启')
		expect(switchInput.closest('td')?.textContent).toContain('宿主声明')

		const wrap = switchInput.closest<HTMLElement>(`.${classes.autoStartSwitchWrap}`)!
		expect(wrap).not.toBeNull()
		await act(async () => {
			wrap.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
			wrap.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
		})
		expect(document.body.textContent).toContain('当前节点的自动启动策略为只读')

		await act(async () => {
			switchInput.click()
		})
		expect(setAutoStart).not.toHaveBeenCalled()
	})

	it('executes batch Enable/Disable auto-start in the selection bar only for writable plugins', async () => {
		const writable = makePlugin('WritablePlugin', {
			lifecycleState: 'stopped',
			desiredState: 'stopped',
			autoStart: false,
		})
		const readonlyDeclared = makePlugin('DeclaredPlugin', {
			lifecycleState: 'running',
			desiredState: 'running',
			autoStart: true,
		})

		const { container, setAutoStart } = await renderView({
			plugins: [writable, readonlyDeclared],
			managedRevision: 'policy:rev:99',
			policySelections: [
				{
					target: { field: 'autoStart', node: readonlyDeclared.address },
					mode: 'declared-first',
					source: 'declared',
					shadowed: false,
				},
			],
		})

		// Selecting only read-only plugin disables batch auto-start buttons
		const readonlyCheckbox = container.querySelector<HTMLInputElement>(
			`tbody input[type="checkbox"][aria-label="${readonlyDeclared.displayName}"]`,
		)!
		await act(async () => {
			readonlyCheckbox.click()
		})
		const batchOnBtn = [...container.querySelectorAll('button')].find((b) =>
			b.textContent?.includes('开启自启'),
		)!
		const batchOffBtn = [...container.querySelectorAll('button')].find((b) =>
			b.textContent?.includes('关闭自启'),
		)!
		expect(batchOnBtn.disabled).toBe(true)
		expect(batchOffBtn.disabled).toBe(true)

		// Also select writable plugin -> buttons enabled and send only writable target
		const writableCheckbox = container.querySelector<HTMLInputElement>(
			`tbody input[type="checkbox"][aria-label="${writable.displayName}"]`,
		)!
		await act(async () => {
			writableCheckbox.click()
		})
		expect(batchOnBtn.disabled).toBe(false)
		expect(batchOffBtn.disabled).toBe(false)

		await act(async () => {
			batchOnBtn.click()
		})
		expect(setAutoStart).toHaveBeenCalledTimes(1)
		expect(setAutoStart).toHaveBeenCalledWith([{ address: writable.address, autoStart: true }], {
			expectedManagedRevision: 'policy:rev:99',
		})
		expect(mocks.notifyAndRecord).toHaveBeenCalledWith(
			expect.objectContaining({
				title: '已开启自动启动',
				color: 'teal',
			}),
		)
		// Selection cleared on success
		expect(container.textContent).not.toContain('已选 2 项')

		// Select writable plugin again and trigger batch disable with failure -> keeps selection
		mocks.notifyAndRecord.mockReset()
		setAutoStart.mockResolvedValueOnce({
			ok: false,
			status: 'rejected',
			results: [rejectedControl('graph_rejected', writable.address)],
		})
		await act(async () => {
			writableCheckbox.click()
		})
		const batchOffBtn2 = [...container.querySelectorAll('button')].find((b) =>
			b.textContent?.includes('关闭自启'),
		)!
		await act(async () => {
			batchOffBtn2.click()
		})
		expect(setAutoStart).toHaveBeenLastCalledWith(
			[{ address: writable.address, autoStart: false }],
			{ expectedManagedRevision: 'policy:rev:99' },
		)
		expect(mocks.notifyAndRecord).toHaveBeenCalledWith(
			expect.objectContaining({
				color: 'red',
				message: expect.stringContaining('graph_rejected'),
			}),
		)
		expect(container.textContent).toContain('已选 1 项')
	})
})
