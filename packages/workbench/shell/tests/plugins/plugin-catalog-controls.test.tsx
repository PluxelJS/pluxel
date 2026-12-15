// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import type {
	PluginControlBatchResult,
	PolicyResult,
	RuntimeManagementClient,
} from '@pluxel/services/management/client'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, type ComponentProps, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createManagementQueryClient, managementQueryKeys } from '../../src/app/managementQuery'
import type { notifyAndRecord } from '../../src/app/notifications/notifyBridge'
import { PluginCatalog } from '../../src/app/plugins/catalog/PluginCatalog'
import type { PluginOrganizer } from '../../src/app/plugins/catalog/organizer/PluginOrganizer'
import { PluginScopeProvider } from '../../src/app/plugins/detail/context'
import { ActionBar } from '../../src/app/plugins/detail/controls/ActionBar'
import { refreshPluginReadModels } from '../../src/app/plugins/pluginReadModels'
import { isActiveHotkeyScope } from '../../src/app/workbench/hotkeyScope'
import { RuntimeManagementClientProvider } from '../../src/runtime'
import {
	appliedControl,
	controlCatalog,
	controlNode,
	controlStatus,
	invalidControlBatch,
	lifecycleFailedControl,
	rejectedControl,
	unknownControl,
} from '../fixtures/plugin-controls'
import { prepareReactDom } from '../fixtures/react-dom'

const notify = vi.hoisted(() => vi.fn<typeof notifyAndRecord>())
vi.mock('../../src/app/notifications/notifyBridge', () => ({ notifyAndRecord: notify }))
// Keep the real catalog selection, hotkeys, and mutation handlers without mounting its drag-and-drop view.
vi.mock('../../src/app/plugins/catalog/organizer/PluginOrganizer', () => ({
	PluginOrganizer: ({ statuses, onSelectedIdsChange }: ComponentProps<typeof PluginOrganizer>) => (
		<div tabIndex={-1} data-testid="catalog-item">
			<button type="button" onClick={() => onSelectedIdsChange?.(Object.keys(statuses))}>
				选择全部
			</button>
		</div>
	),
}))

const mounted: Root[] = []
const queryClients: QueryClient[] = []

beforeEach(() => {
	prepareReactDom()
	notify.mockClear()
	window.localStorage.clear()
})

afterEach(async () => {
	await act(async () => {
		for (const root of mounted.splice(0)) root.unmount()
	})
	for (const queryClient of queryClients.splice(0)) queryClient.clear()
	document.body.replaceChildren()
	window.localStorage.clear()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

describe('plugin control batch notifications', () => {
	const first = controlNode('FirstPlugin')
	const second = controlNode('SecondPlugin')
	const statuses = [controlStatus(first), controlStatus(second)]
	const applied: PluginControlBatchResult = {
		ok: true,
		status: 'applied',
		managedRevision: 'policy:test:1',
		results: [appliedControl(first), appliedControl(second)],
	}
	const execution = {
		startTimeoutMs: 1500,
		drainTimeoutMs: 1500,
		startConcurrency: 4,
		stopConcurrency: 4,
	}
	const restoredPolicy: Extract<PolicyResult, { ok: true }> = {
		ok: true,
		readonly: false,
		managedInput: { autoStart: [{ node: first, autoStart: true }] },
		effective: {
			autoStart: [first, second],
			forks: [],
			providerDefaults: [],
			dependencyOverrides: [],
			...execution,
		},
		mode: {
			...controlCatalog().policy.mode,
			startTimeoutMs: 'declared-first',
			drainTimeoutMs: 'declared-first',
			startConcurrency: 'declared-first',
			stopConcurrency: 'declared-first',
		},
		sources: {
			providerDefaults: 'default',
			startTimeoutMs: 'default',
			drainTimeoutMs: 'default',
			startConcurrency: 'default',
			stopConcurrency: 'default',
		},
		managedRevision: 'policy:test:2',
		nodeModes: [],
		selections: [],
		shadowedFields: [],
		appliedExecution: execution,
		pendingExecutionFields: [],
		application: 'applied',
		persistence: { status: 'confirmed', retention: 'session' },
	}
	const failures: ReadonlyArray<{
		label: string
		batch: Extract<PluginControlBatchResult, { ok: false }>
		autoStartTitle: string
		message: string
		color: string
	}> = [
		{
			label: 'partially applied',
			batch: {
				ok: false,
				status: 'partially-applied',
				results: [appliedControl(first), rejectedControl('graph_rejected', second)],
			},
			autoStartTitle: '自动启动策略部分应用',
			message: 'SecondPlugin：graph_rejected: policy changed',
			color: 'red',
		},
		{
			label: 'applied with issues',
			batch: {
				ok: false,
				status: 'applied-with-issues',
				results: [appliedControl(first), lifecycleFailedControl(second)],
			},
			autoStartTitle: '自动启动策略已应用，运行协调存在问题',
			message: 'SecondPlugin：策略已应用；Plugin lifecycle application completed with issues',
			color: 'red',
		},
		{
			label: 'unknown',
			batch: {
				ok: false,
				status: 'unknown',
				results: [appliedControl(first), unknownControl(second)],
			},
			autoStartTitle: '自动启动策略应用结果待核对',
			message: 'SecondPlugin：Policy write outcome is unknown',
			color: 'yellow',
		},
		{
			label: 'revision conflict',
			batch: {
				ok: false,
				status: 'rejected',
				results: [
					rejectedControl('revision_conflict', first),
					rejectedControl('revision_conflict', second),
				],
			},
			autoStartTitle: '自动启动策略更新被拒绝',
			message:
				'FirstPlugin：revision_conflict: policy changed\nSecondPlugin：revision_conflict: policy changed',
			color: 'red',
		},
		{
			label: 'invalid batch',
			batch: {
				ok: false,
				status: 'rejected',
				code: 'invalid_input',
				state: 'unchanged',
				error: 'Managed policy revision is required',
				results: [],
			},
			autoStartTitle: '自动启动策略更新被拒绝',
			message: 'Managed policy revision is required',
			color: 'red',
		},
	]

	async function mount(children: ReactNode) {
		const container = document.createElement('div')
		document.body.appendChild(container)
		const root = createRoot(container)
		mounted.push(root)
		await act(async () => root.render(<MantineProvider>{children}</MantineProvider>))
		return container
	}

	async function click(container: HTMLElement, selector: string) {
		const element = container.querySelector<HTMLElement>(selector)
		if (!element) throw new Error(`Missing action: ${selector}`)
		await act(async () => element.click())
	}

	async function mountControls(
		client: RuntimeManagementClient,
		plugins = statuses,
		mode: 'catalog' | 'detail' = 'catalog',
	) {
		const queryClient = createManagementQueryClient()
		queryClients.push(queryClient)
		const baseline = controlCatalog(plugins)
		const snapshot =
			plugins === statuses
				? ({
						...baseline,
						policy: {
							...baseline.policy,
							mode: { ...baseline.policy.mode, autoStart: 'saved-first' },
							selections: [
								{
									target: { field: 'autoStart', node: first },
									mode: 'saved-first',
									source: 'saved',
									shadowed: false,
								},
								{
									target: { field: 'autoStart', node: second },
									mode: 'saved-first',
									source: 'declared',
									shadowed: false,
								},
							],
						},
					} as const)
				: baseline
		queryClient.setQueryData(managementQueryKeys.pluginOverview(), snapshot)
		return mount(
			<RuntimeManagementClientProvider client={client}>
				<QueryClientProvider client={queryClient}>
					{mode === 'catalog' ? (
						<PluginCatalog />
					) : (
						<PluginScopeProvider
							value={{
								dependencyGraph: { detail: null, isLoading: false, isStale: false },
								status: snapshot.plugins[0]!,
								refetch: () => refreshPluginReadModels(queryClient),
							}}
						>
							<ActionBar />
						</PluginScopeProvider>
					)}
				</QueryClientProvider>
			</RuntimeManagementClientProvider>,
		)
	}

	function clientDouble(batch: PluginControlBatchResult, plugins = statuses) {
		const setAutoStart = vi
			.fn<RuntimeManagementClient['plugins']['setAutoStart']>()
			.mockResolvedValue(batch)
		const applyLifecycleCommands = vi
			.fn<RuntimeManagementClient['plugins']['applyLifecycleCommands']>()
			.mockResolvedValue(batch)
		const snapshot = vi.fn().mockResolvedValue(controlCatalog(plugins, 'policy:test:1'))
		const patch = vi
			.fn<RuntimeManagementClient['policy']['patch']>()
			.mockResolvedValue(restoredPolicy)
		const client = {
			catalog: { snapshot },
			plugins: { setAutoStart, applyLifecycleCommands },
			policy: { patch },
		} as unknown as RuntimeManagementClient
		return { client, setAutoStart, applyLifecycleCommands, snapshot, patch }
	}

	it('shows the original server rejection for a catalog selection larger than 1000', async () => {
		const plugins = Array.from({ length: 1001 }, (_, index) =>
			controlStatus(controlNode(`Plugin${index}`)),
		)
		const batch = invalidControlBatch()
		const { client, setAutoStart, snapshot } = clientDouble(batch, plugins)
		const container = await mountControls(client, plugins)
		await click(container, '.plx-pluginCatalog__body button')
		await click(container, 'button[aria-label="关闭自动启动"]')

		expect(setAutoStart).toHaveBeenCalledExactlyOnceWith(
			plugins.map(({ address }) => ({ address, autoStart: false })),
			{ expectedManagedRevision: 'policy:test:0' },
		)
		expect(snapshot).not.toHaveBeenCalled()
		expect(notify).toHaveBeenCalledOnce()
		const notification = notify.mock.calls[0]![0]
		expect(notification).toMatchObject({
			title: '自动启动策略更新被拒绝',
			message: 'Plugin auto-start items must contain at most 1000 items',
			color: 'red',
		})
		expect(JSON.parse(notification.diagnosticText!)).toEqual(batch)
	})

	it.each(failures)(
		'keeps the authoritative $label decision in bulk notifications',
		async ({ batch, autoStartTitle, message, color }) => {
			const { client, setAutoStart } = clientDouble(batch)
			const container = await mountControls(client)
			await click(container, '.plx-pluginCatalog__body button')
			await click(container, 'button[aria-label="关闭自动启动"]')

			expect(setAutoStart).toHaveBeenCalledOnce()
			expect(notify).toHaveBeenCalledOnce()
			const notification = notify.mock.calls[0]![0]
			expect(notification).toMatchObject({
				title: autoStartTitle,
				message,
				color,
				autoClose: false,
			})
			expect(JSON.parse(notification.diagnosticText!)).toEqual(batch)
		},
	)

	it('restores both explicit saved values and absence of a saved record in one patch', async () => {
		const { client, setAutoStart, patch } = clientDouble(applied)
		const container = await mountControls(client)
		await click(container, '.plx-pluginCatalog__body button')
		await click(container, 'button[aria-label="关闭自动启动"]')
		const completed = notify.mock.calls[0]![0]
		expect(JSON.parse(completed.diagnosticText!)).toEqual(applied)
		const undo = await mount(completed.message)
		await click(undo, 'button[aria-label="恢复原自动启动策略"]')
		expect(patch).toHaveBeenCalledExactlyOnceWith(
			{
				autoStart: [{ node: first, autoStart: true }],
				reset: [{ field: 'autoStart', node: second }],
			},
			{ expectedManagedRevision: applied.managedRevision },
		)
		expect(notify.mock.calls[1]![0]).toMatchObject({ title: '已恢复原策略', color: 'green' })
		expect(JSON.parse(notify.mock.calls[1]![0].diagnosticText!)).toEqual(restoredPolicy)
		expect(setAutoStart).toHaveBeenCalledOnce()
	})

	it('keeps the original batch revision when the refresh observes another client write', async () => {
		const conflict: PolicyResult = {
			ok: false,
			code: 'revision_conflict',
			state: 'unchanged',
			message: 'Policy changed',
			managedRevision: 'policy:test:2',
			persistence: { status: 'unchanged' },
		}
		const { client, patch, snapshot } = clientDouble(applied)
		snapshot.mockResolvedValue(controlCatalog(statuses, 'policy:test:2'))
		patch.mockResolvedValueOnce(conflict)
		const container = await mountControls(client)
		await click(container, '.plx-pluginCatalog__body button')
		await click(container, 'button[aria-label="关闭自动启动"]')
		expect(snapshot).toHaveBeenCalled()
		const undo = await mount(notify.mock.calls[0]![0].message)
		await click(undo, 'button[aria-label="恢复原自动启动策略"]')

		expect(patch).toHaveBeenCalledExactlyOnceWith(
			{
				autoStart: [{ node: first, autoStart: true }],
				reset: [{ field: 'autoStart', node: second }],
			},
			{ expectedManagedRevision: applied.managedRevision },
		)
		expect(notify.mock.calls[1]![0]).toMatchObject({
			title: '策略恢复被拒绝',
			message: 'Policy changed',
			color: 'red',
		})
		expect(JSON.parse(notify.mock.calls[1]![0].diagnosticText!)).toEqual(conflict)
	})

	it('reports undo transport failure without resubmitting it', async () => {
		const { client, setAutoStart, patch } = clientDouble(applied)
		patch.mockRejectedValueOnce(new Error('transport disconnected'))
		const container = await mountControls(client)
		await click(container, '.plx-pluginCatalog__body button')
		await click(container, 'button[aria-label="关闭自动启动"]')
		const undo = await mount(notify.mock.calls[0]![0].message)
		await click(undo, 'button[aria-label="恢复原自动启动策略"]')
		expect(setAutoStart).toHaveBeenCalledOnce()
		expect(patch).toHaveBeenCalledOnce()
		expect(notify).toHaveBeenCalledTimes(2)
		expect(notify.mock.calls[1]![0]).toMatchObject({
			title: '恢复失败',
			message: 'transport disconnected',
			color: 'red',
		})
	})

	it.each([
		['setAutoStart', 'input[type="checkbox"]'],
		['applyLifecycleCommands', '.plx-pluginWorkbench__lifecycleActions button:last-child'],
	] as const)(
		'refreshes each read model once after a %s transport failure',
		async (method, selector) => {
			const api = clientDouble(applied)
			api[method].mockRejectedValueOnce(new Error('transport disconnected'))
			const container = await mountControls(api.client, statuses, 'detail')
			const invalidate = vi.spyOn(queryClients.at(-1)!, 'invalidateQueries')
			await click(container, selector)

			expect(api[method]).toHaveBeenCalledOnce()
			expect(invalidate).toHaveBeenCalledTimes(2)
			expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual(
				expect.arrayContaining([
					managementQueryKeys.pluginOverview(),
					managementQueryKeys.pluginDependencyGraph(),
				]),
			)
			expect(api.snapshot).toHaveBeenCalledOnce()
			expect(notify).toHaveBeenCalledOnce()
			expect(notify.mock.calls[0]![0]).toMatchObject({
				message: 'transport disconnected',
				color: 'red',
			})
		},
	)

	it('shows top-level auto-start rejection in the single-plugin action bar', async () => {
		const batch = invalidControlBatch('Managed policy revision is required')
		const { client, setAutoStart } = clientDouble(batch)
		const container = await mountControls(client, statuses, 'detail')
		await click(container, 'input[type="checkbox"]')

		expect(setAutoStart).toHaveBeenCalledOnce()
		expect(notify.mock.calls[0]![0]).toMatchObject({
			title: '自动启动策略更新被拒绝',
			message: 'Managed policy revision is required',
			color: 'red',
		})
		expect(JSON.parse(notify.mock.calls[0]![0].diagnosticText!)).toEqual(batch)
	})

	it('does not show success when a single auto-start request receives an empty applied batch', async () => {
		const { client, setAutoStart } = clientDouble({ ok: true, status: 'applied', results: [] })
		const container = await mountControls(client, statuses, 'detail')
		await click(container, 'input[type="checkbox"]')

		expect(setAutoStart).toHaveBeenCalledOnce()
		expect(notify).toHaveBeenCalledOnce()
		expect(notify.mock.calls[0]![0]).toMatchObject({
			title: '自动启动策略更新失败',
			message: '运行时返回的自动启动策略结果数量与请求不一致',
			color: 'red',
		})
	})

	it.each([
		{
			label: 'lifecycle issue',
			batch: {
				ok: false,
				status: 'applied-with-issues',
				results: [lifecycleFailedControl(first)],
			} satisfies PluginControlBatchResult,
			title: 'Plugin 重启失败',
			color: 'red',
			message: 'FirstPlugin：database unavailable',
		},
		{
			label: 'unknown',
			batch: {
				ok: false,
				status: 'unknown',
				results: [unknownControl(first)],
			} satisfies PluginControlBatchResult,
			title: '生命周期命令结果待核对',
			color: 'yellow',
			message: 'FirstPlugin：Policy write outcome is unknown',
		},
	])(
		'preserves the $label lifecycle receipt and diagnostic detail in the action bar',
		async ({ batch, title, color, message }) => {
			const { client, applyLifecycleCommands } = clientDouble(batch)
			const container = await mountControls(client, statuses, 'detail')
			await click(container, '.plx-pluginWorkbench__lifecycleActions button:last-child')

			expect(applyLifecycleCommands).toHaveBeenCalledExactlyOnceWith([
				{ address: first, command: 'restart' },
			])
			expect(notify.mock.calls[0]![0]).toMatchObject({ title, color, message })
			expect(JSON.parse(notify.mock.calls[0]![0].diagnosticText!)).toEqual({
				command: 'restart',
				batch,
			})
		},
	)
})

describe('hotkeyScope & PluginCatalog window hotkeys', () => {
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

	it('scopes PluginCatalog window hotkeys so sibling panes are never hijacked', async () => {
		const queryClient = createManagementQueryClient()
		queryClients.push(queryClient)
		const node = controlNode('DemoPlugin')
		const snapshot = controlCatalog([controlStatus(node)])
		queryClient.setQueryData(managementQueryKeys.pluginOverview(), snapshot)
		const client = {
			catalog: { updateLayout: vi.fn() },
			plugins: {},
			policy: {},
		} as unknown as RuntimeManagementClient

		const container = document.body.appendChild(document.createElement('div'))
		const root = createRoot(container)
		mounted.push(root)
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
			await vi.waitUntil(() => document.querySelector('[role="dialog"]') !== null, { interval: 5 })
		})
		expect(document.querySelector('[role="dialog"]')).not.toBeNull()

		const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
		await act(async () => {
			dialog.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
			)
		})
		await act(async () => {
			await vi.waitUntil(() => document.querySelector('[role="dialog"]') === null, { interval: 5 })
		})
	})
})
