// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import type { PluginNodeAddress } from '@pluxel/core'
import type {
	PluginControlBatchResult,
	PluginStatusSnapshot,
	RuntimeManagementClient,
} from '@pluxel/services/management/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, forwardRef, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createManagementQueryClient, managementQueryKeys } from '../../src/app/managementQuery'
import type { PluginCatalogFilterPreset } from '../../src/app/constants'
import { buildPluginOverview } from '../../src/app/plugins/pluginOverviewModel'
import { RuntimeManagementClientProvider } from '../../src/runtime'
import { buildPluginLogsHref } from '../../src/workbench/paths'
import {
	appliedControl,
	controlCatalog,
	controlNode,
	controlStatus,
	rejectedControl,
} from '../fixtures/plugin-controls'
import { prepareNativeWorkbenchDom } from '../fixtures/native-workbench'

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

afterEach(async () => {
	await act(async () => {
		for (const root of roots.splice(0)) root.unmount()
	})
	document.body.replaceChildren()
	mocks.notifyAndRecord.mockReset()
})

async function renderView(options: {
	plugins: PluginStatusSnapshot[]
	initialFilter?: PluginCatalogFilterPreset
	applyLifecycleCommands?: (
		commands: readonly { address: PluginNodeAddress; command: 'start' | 'stop' | 'restart' }[],
	) => Promise<PluginControlBatchResult>
}) {
	const catalog = controlCatalog(options.plugins)
	const applyLifecycleCommands = vi.fn(
		options.applyLifecycleCommands ??
			(async (commands) => ({
				ok: true as const,
				status: 'applied' as const,
				results: commands.map((item) => appliedControl(item.address)),
			})),
	)
	const client = {
		catalog: { snapshot: vi.fn(async () => catalog) },
		plugins: { applyLifecycleCommands },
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

	return { container, applyLifecycleCommands, root, queryClient, client }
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

describe('PluginsOperationsView (/plugins operations table)', () => {
	it('maps catalog filter presets cleanly into table status filters', () => {
		expect(mapPresetToOpsFilter(undefined)).toBe('all')
		expect(mapPresetToOpsFilter('all')).toBe('all')
		expect(mapPresetToOpsFilter('running')).toBe('running')
		expect(mapPresetToOpsFilter('stopped')).toBe('stopped')
		expect(mapPresetToOpsFilter('attention')).toBe('attention')
		expect(mapPresetToOpsFilter('unavailable')).toBe('attention')
	})

	it('renders plugin rows with detail links, status/attention info, logs href, and filters by status and search', async () => {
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
		})
		const broken = makePlugin('BrokenPlugin', {
			packageName: '@acme/broken',
			lifecycleState: 'stopped',
			desiredState: 'running',
			autoStart: true,
			issues: [{ id: '1', code: 'start-failed', message: 'port 8080 in use' }] as never,
		})

		const { container } = await renderView({ plugins: [alpha, beta, broken] })

		expect(bodyRows(container)).toHaveLength(3)
		// Detail link & logs link for AlphaPlugin
		const alphaLink = container.querySelector<HTMLAnchorElement>(
			`a[href="/plugins/${alpha.route}"]`,
		)
		expect(alphaLink?.textContent).toBe('AlphaPlugin')
		const logsLink = container.querySelector<HTMLAnchorElement>(
			`a[href="${buildPluginLogsHref(alpha.address)}"]`,
		)
		expect(logsLink).not.toBeNull()
		// Blocking attention reason appears in BrokenPlugin row
		expect(container.textContent).toContain('port 8080 in use')

		// Filter via SegmentedControl: Running
		const runningRadio = container.querySelector<HTMLInputElement>(
			'input[type="radio"][value="running"]',
		)!
		await act(async () => {
			runningRadio.click()
		})
		expect(bodyRows(container)).toHaveLength(1)
		expect(bodyRows(container)[0]!.textContent).toContain('AlphaPlugin')

		// Filter via SegmentedControl: Attention
		const attentionRadio = container.querySelector<HTMLInputElement>(
			'input[type="radio"][value="attention"]',
		)!
		await act(async () => {
			attentionRadio.click()
		})
		expect(bodyRows(container)).toHaveLength(1)
		expect(bodyRows(container)[0]!.textContent).toContain('BrokenPlugin')

		// Reset to All and filter by search query matching source path
		const allRadio = container.querySelector<HTMLInputElement>('input[type="radio"][value="all"]')!
		await act(async () => {
			allRadio.click()
		})
		const searchInput = container.querySelector<HTMLInputElement>('input[placeholder]')!
		await act(async () => {
			setInputValue(searchInput, 'src/beta.ts')
		})
		expect(bodyRows(container)).toHaveLength(1)
		expect(bodyRows(container)[0]!.textContent).toContain('BetaPlugin')

		// Non-matching search shows empty row, then clear button restores all rows
		await act(async () => {
			setInputValue(searchInput, 'does-not-exist')
		})
		expect(bodyRows(container)).toHaveLength(1)
		expect(container.textContent).toContain('没有匹配的插件')

		const clearBtn = container.querySelector<HTMLButtonElement>('button.plx-inputClear')!
		expect(clearBtn).not.toBeNull()
		await act(async () => {
			clearBtn.click()
		})
		expect(bodyRows(container)).toHaveLength(3)
	})

	it('syncs initialFilter from URL search preset into the active table filter', async () => {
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

		const attentionRadio = container.querySelector<HTMLInputElement>(
			'input[type="radio"][value="attention"]',
		)!
		expect(attentionRadio.checked).toBe(true)
		expect(bodyRows(container)).toHaveLength(1)
		expect(bodyRows(container)[0]!.textContent).toContain('FailingPlugin')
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
})
