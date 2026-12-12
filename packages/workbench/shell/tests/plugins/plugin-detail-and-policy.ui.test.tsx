// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import type { PluginNodeAddress } from '@pluxel/core'
import type { HostExecutionPolicy, HostPolicyInput } from '@pluxel/host'
import { HOST_POLICY_FIELDS } from '@pluxel/host/internal/protocol'
import type {
	PluginCatalogSnapshot,
	PluginDependencyGraphNode,
	PluginDependencyGraphSnapshot,
	PluginStatusSnapshot,
	PolicyResult,
	RuntimeManagementClient,
} from '@pluxel/services/management/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HostExecutionPolicy as Editor } from '../../src/app/home/HostExecutionPolicy'
import {
	createManagementQueryClient,
	managementQueryKeys,
	ManagementQueryProvider,
} from '../../src/app/managementQuery'
import { PluginGraphRenderer } from '../../src/app/plugin-graph/PluginGraphRenderer'
import type {
	PluginGraphVisualEdge,
	PluginGraphVisualModel,
	PluginGraphVisualNode,
} from '../../src/app/plugin-graph/pluginGraphModel'
import { BulkActionsBar } from '../../src/app/plugins/catalog/components/BulkActionsBar'
import { PluginRuntimeSummaryCard } from '../../src/app/plugins/detail/cards/PluginRuntimeSummaryCard'
import { PluginScopeProvider } from '../../src/app/plugins/detail/context'
import { ActionBar } from '../../src/app/plugins/detail/controls/ActionBar'
import { usePluginDetail } from '../../src/app/plugins/detail/usePluginDetail'
import type { PluginDependencyGraphProjection } from '../../src/app/plugins/pluginDependencyGraphModel'
import type { PluginStatusEntry } from '../../src/app/plugins/pluginOverview'
import { buildPluginOverview } from '../../src/app/plugins/pluginOverviewModel'
import { RuntimeManagementClientProvider } from '../../src/runtime'
import { controlCatalog } from '../fixtures/plugin-controls'
import { prepareReactDom } from '../fixtures/react-dom'

const mounted: Root[] = []

beforeEach(() => {
	prepareReactDom()
})

afterEach(async () => {
	await act(async () => {
		for (const root of mounted.splice(0)) root.unmount()
	})
	document.body.replaceChildren()
	window.localStorage.clear()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

describe('HostExecutionPolicy', () => {
	const appliedExecution: HostExecutionPolicy = {
		startTimeoutMs: 1500,
		drainTimeoutMs: 8000,
		startConcurrency: 8,
		stopConcurrency: 1,
	}

	function policySnapshot(revision: string, managedInput: HostPolicyInput = {}): PolicyResult {
		const { startConcurrency, stopConcurrency } = managedInput
		return {
			ok: true,
			readonly: false,
			managedInput,
			effective: {
				...appliedExecution,
				startConcurrency: startConcurrency ?? appliedExecution.startConcurrency,
				stopConcurrency: stopConcurrency ?? appliedExecution.stopConcurrency,
				autoStart: [],
				forks: [],
				providerDefaults: [],
				dependencyOverrides: [],
			},
			mode: Object.fromEntries(
				HOST_POLICY_FIELDS.map((field) => [field, 'saved-first']),
			) as Extract<PolicyResult, { ok: true }>['mode'],
			sources: {
				providerDefaults: 'default',
				startTimeoutMs: 'default',
				drainTimeoutMs: 'default',
				startConcurrency: startConcurrency === undefined ? 'default' : 'saved',
				stopConcurrency: stopConcurrency === undefined ? 'default' : 'saved',
			},
			shadowedFields: [],
			nodeModes: [],
			selections: [],
			managedRevision: revision,
			appliedExecution,
			pendingExecutionFields: [
				...(startConcurrency === undefined ? [] : ['startConcurrency' as const]),
				...(stopConcurrency === undefined ? [] : ['stopConcurrency' as const]),
			],
			application:
				startConcurrency === undefined && stopConcurrency === undefined
					? 'applied'
					: 'requires-host-recreation',
			persistence: { status: 'unchanged' },
		}
	}

	it('keeps the edited execution budget across a revision conflict and retries only that field', async () => {
		const root = createRoot(document.body.appendChild(document.createElement('div')))
		mounted.push(root)
		const get = vi
			.fn()
			.mockResolvedValueOnce(policySnapshot('policy:first'))
			.mockResolvedValue(policySnapshot('policy:later', { stopConcurrency: 4 }))
		const patch = vi
			.fn()
			.mockResolvedValueOnce({
				ok: false,
				code: 'revision_conflict',
				state: 'unchanged',
				message: 'Policy changed',
			})
			.mockResolvedValueOnce(
				policySnapshot('policy:saved', { startConcurrency: 3, stopConcurrency: 4 }),
			)
		const client = { policy: { get, patch } } as unknown as RuntimeManagementClient
		await act(async () =>
			root.render(
				<MantineProvider env="test">
					<RuntimeManagementClientProvider client={client}>
						<ManagementQueryProvider>
							<Editor />
						</ManagementQueryProvider>
					</RuntimeManagementClientProvider>
				</MantineProvider>,
			),
		)
		await act(async () => document.querySelector<HTMLButtonElement>('button')!.click())
		const labeledInput = (text: string) => {
			const label = [...document.querySelectorAll('label')].find(
				(element) => element.textContent === text,
			)!
			return document.getElementById(label.htmlFor) as HTMLInputElement
		}
		const submit = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!
		await act(async () => {
			await vi.waitFor(() => expect(submit()).toBeTruthy(), { interval: 5 })
		})
		const budget = labeledInput('启动并发预算')
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(budget, '3')
			budget.dispatchEvent(new Event('input', { bubbles: true }))
		})
		expect(submit().disabled).toBe(false)
		await act(async () => submit().click())
		await act(async () => {
			await vi.waitFor(() => expect(document.body.textContent).toContain('执行策略版本已变化'), {
				interval: 5,
			})
		})
		expect(labeledInput('启动并发预算').value).toBe('3')
		expect(labeledInput('停止并发预算').value).toBe('4')
		expect(patch).toHaveBeenNthCalledWith(
			1,
			{ startConcurrency: 3, reset: [] },
			{ expectedManagedRevision: 'policy:first' },
		)
		await act(async () => submit().click())
		await act(async () => {
			await vi.waitFor(
				() =>
					expect(patch).toHaveBeenNthCalledWith(
						2,
						{ startConcurrency: 3, reset: [] },
						{ expectedManagedRevision: 'policy:later' },
					),
				{ interval: 5 },
			)
			await vi.waitFor(() => expect(submit().disabled).toBe(true), { interval: 5 })
		})
		expect(document.body.textContent).toContain('当前采用 8，重建后采用 3')
	})
})

describe('plugin detail refresh', () => {
	const owner = refreshNode('OwnerPlugin')
	const ownerStatus = refreshStatus(owner)
	const oldGraph = refreshGraph(ownerStatus)
	const committedAfterMutation = refreshGraph({
		...ownerStatus,
		autoStart: false,
		desiredState: 'stopped',
		activationReason: null,
		lifecycleState: 'stopped',
	})

	it('disables declared auto-start controls while keeping session controls and selection usable', async () => {
		const snapshot: PluginCatalogSnapshot = {
			...pluginCatalog(ownerStatus),
			policy: {
				...controlCatalog().policy,
				selections: [
					{
						target: { field: 'autoStart', node: owner },
						mode: 'declared-first',
						source: 'declared',
						shadowed: false,
					},
				],
			},
		}
		const client = {
			catalog: { snapshot: vi.fn().mockResolvedValue(snapshot) },
		} as unknown as RuntimeManagementClient
		const queryClient = createManagementQueryClient()
		queryClient.setQueryData(managementQueryKeys.pluginOverview(), buildPluginOverview(snapshot))
		const onBulkAction = vi.fn()
		const container = document.createElement('div')
		document.body.appendChild(container)
		const root = createRoot(container)
		mounted.push(root)
		await act(async () => {
			root.render(
				<RuntimeManagementClientProvider client={client}>
					<QueryClientProvider client={queryClient}>
						<MantineProvider>
							<PluginScopeProvider
								value={{
									owner,
									pluginRoute: ownerStatus.route,
									pluginLabel: ownerStatus.displayName,
									description: '',
									dependencyGraph: { detail: null, isLoading: false, isStale: false },
									status: buildPluginOverview(snapshot).status.statuses[0]!,
									refetch: async () => {},
								}}
							>
								<ActionBar />
								<BulkActionsBar
									count={1}
									busy={false}
									canChangeAutoStart={false}
									onAction={onBulkAction}
								/>
							</PluginScopeProvider>
						</MantineProvider>
					</QueryClientProvider>
				</RuntimeManagementClientProvider>,
			)
		})
		expect(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled).toBe(true)
		const bulkOn = container.querySelector<HTMLButtonElement>('button[aria-label="开启自动启动"]')!
		const bulkOff = container.querySelector<HTMLButtonElement>('button[aria-label="关闭自动启动"]')!
		const clear = container.querySelector<HTMLButtonElement>('button[aria-label="清空选择"]')!
		expect(bulkOn.disabled).toBe(true)
		expect(bulkOff.disabled).toBe(true)
		expect(clear.disabled).toBe(false)
		const lifecycle = [
			...container.querySelectorAll<HTMLButtonElement>(
				'.plx-pluginWorkbench__lifecycleActions button',
			),
		]
		expect(lifecycle.map((button) => [button.textContent, button.disabled])).toEqual([
			['停止', false],
			['重启', false],
		])
		await act(async () => {
			bulkOn.click()
			bulkOff.click()
			clear.click()
		})
		expect(onBulkAction).toHaveBeenCalledExactlyOnceWith('clear')
	})

	it('keeps the refreshed dependency graph after an older transport read returns', async () => {
		const oldRead = Promise.withResolvers<PluginDependencyGraphSnapshot>()
		const graphRead = vi
			.fn<() => Promise<PluginDependencyGraphSnapshot>>()
			.mockReturnValueOnce(oldRead.promise)
			.mockResolvedValueOnce(committedAfterMutation)
		const client = {
			catalog: { snapshot: vi.fn().mockResolvedValue(pluginCatalog(ownerStatus)) },
			dependencies: { graph: graphRead },
		} as unknown as RuntimeManagementClient
		let detail: ReturnType<typeof usePluginDetail> | undefined

		function Probe() {
			detail = usePluginDetail(ownerStatus.route)
			return null
		}

		const container = document.createElement('div')
		document.body.appendChild(container)
		const root = createRoot(container)
		const queryClient = createManagementQueryClient()
		mounted.push(root)
		await act(async () => {
			root.render(
				<RuntimeManagementClientProvider client={client}>
					<QueryClientProvider client={queryClient}>
						<Probe />
					</QueryClientProvider>
				</RuntimeManagementClientProvider>,
			)
		})
		expect(graphRead).toHaveBeenCalledOnce()

		await act(async () => detail!.refetch())
		expect(graphRead).toHaveBeenCalledTimes(2)

		await act(async () => {
			oldRead.resolve(oldGraph)
			await oldRead.promise
		})

		const cached = queryClient.getQueryData<PluginDependencyGraphProjection>(
			managementQueryKeys.pluginDependencyGraph(),
		)
		expect(cached?.snapshot).toEqual(committedAfterMutation)
	})
})

describe('plugin runtime summary', () => {
	const summaryStatus: PluginStatusEntry = {
		address: {
			definition: {
				entry: { kind: 'package-root', packageName: '@fixture/tools' },
				exportName: 'ToolsPlugin',
			},
			variant: 'default',
		},
		id: 'v1/package/ToolsPlugin/@fixture/tools',
		route: 'v1/package/ToolsPlugin/@fixture/tools',
		reference: 'untrusted display reference',
		displayName: 'Tools',
		label: 'Tools',
		rootExportName: 'ToolsPlugin',
		autoStart: true,
		sessionIntent: 'inherit',
		desiredState: 'running',
		activationReason: 'auto-start',
		lifecycleState: 'running',
		availability: 'available',
		issues: [],
		execution: {
			kind: 'vite',
			origin: 'fixed',
			artifact: { kind: 'built-module' },
			update: { kind: 'host-reload' },
		},
		recentUpdate: null,
	}

	let writeText: ReturnType<typeof vi.fn>

	beforeEach(() => {
		writeText = vi.fn().mockResolvedValue(undefined)
		Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
	})

	async function mountSummary(initial: PluginStatusEntry = summaryStatus) {
		const container = document.body.appendChild(document.createElement('div'))
		const root = createRoot(container)
		mounted.push(root)
		const render = async (value: PluginStatusEntry) => {
			await act(async () => {
				root.render(
					<MantineProvider env="test">
						<PluginRuntimeSummaryCard status={value} />
					</MantineProvider>,
				)
			})
		}
		await render(initial)
		return { container, render }
	}

	it('defaults to status and source, with detailed diagnostics collapsed and no empty placeholders', async () => {
		const { container } = await mountSummary()
		const details = container.querySelector('details')!
		expect(details.open).toBe(false)
		expect(details.querySelector('summary')?.textContent).toBe('调试信息')
		const summary = container.querySelector('dl[aria-label="运行摘要"]')!
		expect([...summary.querySelectorAll('dt')].map((label) => label.textContent)).toEqual([
			'状态',
			'来源',
		])
		expect([...summary.querySelectorAll('dd')].map((value) => value.textContent)).toEqual([
			'运行中',
			'@fixture/tools',
		])
		expect(container.textContent).not.toContain('暂无描述')
		expect(container.textContent).not.toContain('本进程暂无更新记录')
		expect(details.textContent).toContain('构建模块')
		expect(details.textContent).toContain('package:@fixture/tools::ToolsPlugin')
	})

	it.each([
		{ outcome: 'retained-previous', phase: 'evaluate', label: '更新失败 · 已保留上一版本' },
		{ outcome: 'applied-with-issues', phase: 'lifecycle', label: '上次更新 · 启动失败' },
		{ outcome: 'applied-with-issues', phase: 'commit', label: '本批更新已提交 · 提交后异常' },
		{
			outcome: 'restored-previous',
			phase: 'application-reload',
			label: '应用重载失败 · 已用上一应用定义恢复',
		},
	] as const)(
		'keeps $outcome / $phase and runtime issues visible outside diagnostics',
		async ({ label, ...update }) => {
			const { container } = await mountSummary({
				...summaryStatus,
				recentUpdate: {
					batch: {
						...update,
						scope: update.outcome === 'restored-previous' ? 'application' : 'definitions',
						sequence: 3,
						durationMs: 12,
					},
					lifecycle:
						update.phase === 'lifecycle'
							? {
									issues: [
										{
											phase: 'start',
											kind: 'start_failed',
											message: 'Startup failed',
											blockedBy: null,
										},
									],
								}
							: null,
				},
				issues: [{ id: 'missing', code: 'missing_required_provider', message: '缺少必需依赖' }],
			})
			const warning = container.querySelector('[role="status"]')!
			expect(container.querySelector('details')?.open).toBe(false)
			expect(warning.closest('details')).toBeNull()
			expect(warning.textContent).toBe(label)
			const issue = [...container.querySelectorAll('p')].find(
				(element) => element.textContent === '缺少必需依赖',
			)!
			expect(issue).toBeDefined()
			expect(issue.closest('details')).toBeNull()
		},
	)

	it('copies the canonical reference and bounded diagnosis without display text or raw issue messages', async () => {
		const current: PluginStatusEntry = {
			...summaryStatus,
			recentUpdate: {
				batch: {
					scope: 'definitions',
					outcome: 'applied',
					phase: null,
					sequence: 4,
					durationMs: 8,
				},
				lifecycle: null,
			},
			issues: [
				{
					id: 'missing',
					code: 'missing_required_provider',
					message: 'diagnostic detail omitted from copy',
				},
			],
		}
		const { container } = await mountSummary(current)
		await act(async () => {
			container.querySelector<HTMLButtonElement>('[aria-label="复制插件引用"]')!.click()
		})
		expect(writeText).toHaveBeenLastCalledWith('package:@fixture/tools::ToolsPlugin')
		const details = container.querySelector('details')!
		await act(async () => {
			details.querySelector('summary')!.click()
		})
		expect(details.open).toBe(true)
		await act(async () => {
			details.querySelector<HTMLButtonElement>('button')!.click()
		})
		expect(JSON.parse(writeText.mock.lastCall![0])).toEqual({
			reference: 'package:@fixture/tools::ToolsPlugin',
			execution: current.execution,
			recentUpdate: current.recentUpdate,
			autoStart: true,
			sessionIntent: 'inherit',
			desiredState: 'running',
			activationReason: 'auto-start',
			lifecycleState: 'running',
			availability: 'available',
			issueCodes: ['missing_required_provider'],
		})
	})

	it('keeps expansion across status refreshes but resets it for a different node', async () => {
		const { container, render } = await mountSummary()
		const details = container.querySelector('details')!
		await act(async () => {
			details.querySelector('summary')!.click()
		})
		await render({ ...summaryStatus, sessionIntent: 'run' })
		expect(container.querySelector('details')).toBe(details)
		expect(details.open).toBe(true)
		await render({
			...summaryStatus,
			address: { ...summaryStatus.address, variant: 'fork', forkId: 'other' },
		})
		expect(container.querySelector('details')).not.toBe(details)
		expect(container.querySelector('details')?.open).toBe(false)
	})
})

describe('plugin graph renderer interaction', () => {
	beforeEach(() => {
		vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
			new DOMRect(0, 0, 800, 600),
		)
		vi.stubGlobal(
			'ResizeObserver',
			class {
				constructor(private readonly callback: ResizeObserverCallback) {}
				observe(target: Element) {
					this.callback(
						[
							{
								target,
								contentRect: { width: 800, height: 600 },
							} as ResizeObserverEntry,
						],
						this as unknown as ResizeObserver,
					)
				}
				unobserve() {}
				disconnect() {}
			},
		)
	})

	it('opens relation-free nodes on demand without permanently shrinking the relation canvas', async () => {
		const visual = visualNode()
		const model = Object.freeze({
			view: 'effective' as const,
			mode: 'all' as const,
			nodes: Object.freeze([visual]),
			edges: Object.freeze([]),
			connectedNodes: Object.freeze([]),
			isolatedNodes: Object.freeze([visual]),
			components: Object.freeze([]),
			byId: new Map([[visual.id, visual]]),
			edgeById: new Map(),
			incomingById: new Map(),
			outgoingById: new Map(),
			searchTextById: new Map([[visual.id, `${visual.label} ${visual.reference}`]]),
			topologyKey: `effective|all|n:${visual.id}:1`,
		}) satisfies PluginGraphVisualModel
		const onSelect = vi.fn()
		const container = document.createElement('div')
		container.style.width = '800px'
		container.style.height = '600px'
		document.body.appendChild(container)
		const root = createRoot(container)
		mounted.push(root)

		await act(async () => {
			root.render(<PluginGraphRenderer model={model} selection={null} onSelect={onSelect} />)
			await new Promise<void>((resolve) => setTimeout(resolve, 0))
		})

		expect(container.querySelector('.plx-pluginGraphNode')).toBeNull()
		const toggle = container.querySelector<HTMLButtonElement>('.plx-pluginGraphUnconnectedToggle')
		expect(toggle?.textContent).toContain('独立节点 1')
		await act(async () => {
			toggle?.click()
			await Promise.resolve()
		})

		const node = container.querySelector<HTMLButtonElement>('.plx-pluginGraphNode')
		expect(node).not.toBeNull()
		expect(node?.tabIndex).toBe(0)
		expect(node?.getAttribute('aria-label')).toContain('Plugin 节点')
		expect(node?.getAttribute('aria-label')).toContain('运行中')
		expect(node?.getAttribute('aria-label')).toContain('当前有效图')
		expect(container.querySelector('[role="status"]')?.textContent).toContain(
			'当前筛选下没有依赖关系',
		)
		expect(container.querySelector('.plx-pluginGraphMiniMap')).toBeNull()

		await act(async () => {
			node?.focus()
			node?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
			await Promise.resolve()
		})

		expect(onSelect).toHaveBeenLastCalledWith(null)

		await act(async () => {
			node?.click()
			await Promise.resolve()
		})

		expect(onSelect).toHaveBeenLastCalledWith({ kind: 'node', node: visual })
		expect(container.querySelector('.plx-pluginGraphUnconnectedPanel')).toBeNull()
	})

	it('renders routed read-only edges with keyboard selection and no editor controls', async () => {
		const provider = visualNode('ProviderPlugin', 'Provider Plugin')
		const consumer = visualNode('ConsumerPlugin', 'Consumer Plugin')
		const unrelatedProvider = visualNode('OtherProvider', 'Other Provider')
		const unrelatedConsumer = visualNode('OtherConsumer', 'Other Consumer')
		const edge = visualEdge(provider, consumer, 'edge:provider-consumer')
		const unrelatedEdge = visualEdge(
			unrelatedProvider,
			unrelatedConsumer,
			'edge:other-provider-consumer',
		)
		const nodes = Object.freeze([provider, consumer, unrelatedProvider, unrelatedConsumer])
		const edges = Object.freeze([edge, unrelatedEdge])
		const model = Object.freeze({
			view: 'effective' as const,
			mode: 'all' as const,
			nodes,
			edges,
			connectedNodes: nodes,
			isolatedNodes: Object.freeze([]),
			components: Object.freeze([
				Object.freeze({
					id: 'component:fixture',
					nodes: Object.freeze([provider, consumer]),
					edges: Object.freeze([edge]),
				}),
				Object.freeze({
					id: 'component:unrelated',
					nodes: Object.freeze([unrelatedProvider, unrelatedConsumer]),
					edges: Object.freeze([unrelatedEdge]),
				}),
			]),
			byId: new Map(nodes.map((node) => [node.id, node] as const)),
			edgeById: new Map(edges.map((item) => [item.id, item] as const)),
			incomingById: new Map([
				[consumer.id, Object.freeze([edge])],
				[unrelatedConsumer.id, Object.freeze([unrelatedEdge])],
			]),
			outgoingById: new Map([
				[provider.id, Object.freeze([edge])],
				[unrelatedProvider.id, Object.freeze([unrelatedEdge])],
			]),
			searchTextById: new Map(
				nodes.map((node) => [node.id, `${node.label} ${node.reference}`] as const),
			),
			topologyKey: 'effective|all|two-components',
		}) satisfies PluginGraphVisualModel
		const onSelect = vi.fn()
		const container = document.createElement('div')
		container.style.width = '800px'
		container.style.height = '600px'
		document.body.appendChild(container)
		const root = createRoot(container)
		mounted.push(root)

		await act(async () => {
			root.render(<PluginGraphRenderer model={model} selection={null} onSelect={onSelect} />)
			await new Promise<void>((resolve) => setTimeout(resolve, 0))
		})

		const edgeElement = container.querySelector<SVGGElement>('.plx-pluginGraphEdge')
		expect(edgeElement?.getAttribute('role')).toBe('button')
		expect(edgeElement?.getAttribute('aria-label')).toContain('Provider Plugin 到 Consumer Plugin')
		const viewport = container.querySelector<HTMLElement>('[role="application"]')
		expect(viewport?.getAttribute('aria-label')).toContain('拖动平移、滚轮缩放')
		expect(container.querySelector('.react-flow')).toBeNull()

		await act(async () => {
			edgeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
			await Promise.resolve()
		})

		expect(onSelect).toHaveBeenCalledWith({ kind: 'edge', edge })
		await act(async () => {
			root.render(
				<PluginGraphRenderer
					model={model}
					selection={{ kind: 'edge', edge }}
					onSelect={onSelect}
				/>,
			)
			await Promise.resolve()
		})
		expect(
			container
				.querySelector(`[aria-label^="Other Provider 到 Other Consumer"]`)
				?.getAttribute('data-muted'),
		).toBe('true')
		expect(
			container
				.querySelector(`[aria-label^="Provider Plugin 到 Consumer Plugin"]`)
				?.getAttribute('data-muted'),
		).toBe('false')

		const stage = container.querySelector<HTMLElement>('.plx-pluginGraphStage')
		const fittedTransform = stage?.style.transform
		await act(async () => {
			viewport?.dispatchEvent(
				new WheelEvent('wheel', {
					bubbles: true,
					cancelable: true,
					clientX: 400,
					clientY: 300,
					deltaY: -120,
				}),
			)
			await Promise.resolve()
		})
		expect(stage?.style.transform).not.toBe(fittedTransform)

		await act(async () => {
			viewport?.focus()
			viewport?.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }))
			await Promise.resolve()
		})
		expect(stage?.style.transform).toBe(fittedTransform)

		await act(async () => {
			viewport?.dispatchEvent(pointerEvent('pointerdown', 120, 120))
			viewport?.dispatchEvent(pointerEvent('pointermove', 180, 150))
			viewport?.dispatchEvent(pointerEvent('pointerup', 180, 150))
			await Promise.resolve()
		})
		expect(stage?.style.transform).not.toBe(fittedTransform)
	})
})

function refreshNode(exportName: string): PluginNodeAddress {
	return {
		definition: {
			entry: { kind: 'package-root', packageName: '@fixture/plugin-detail-refresh' },
			exportName,
		},
		variant: 'default',
	}
}

function refreshStatus(address: PluginNodeAddress): PluginStatusSnapshot {
	const name = address.definition.exportName
	return {
		address,
		reference: `package:@fixture/plugin-detail-refresh::${name}`,
		route: `v1/package/${name}/@fixture/plugin-detail-refresh`,
		displayName: name,
		label: { title: name, text: name },
		rootExportName: name,
		autoStart: true,
		sessionIntent: 'inherit',
		desiredState: 'running',
		activationReason: 'auto-start',
		lifecycleState: 'running',
		availability: 'available',
		issues: [],
		execution: {
			kind: 'unreported',
			artifact: { kind: 'unreported' },
			update: { kind: 'unreported' },
		},
		recentUpdate: null,
	}
}

function refreshGraph(nodeStatus: PluginStatusSnapshot): PluginDependencyGraphSnapshot {
	return Object.freeze({
		nodes: Object.freeze([Object.freeze({ status: nodeStatus, effective: true })]),
		edges: Object.freeze([]),
	})
}

function pluginCatalog(nodeStatus: PluginStatusSnapshot): PluginCatalogSnapshot {
	return {
		plugins: [nodeStatus],
		sections: [],
		policy: controlCatalog().policy,
		summary: { total: 1, running: 1, stopped: 0, autoStart: 1 },
	}
}

function visualEdge(
	provider: Extract<PluginGraphVisualNode, { kind: 'plugin' }>,
	consumer: Extract<PluginGraphVisualNode, { kind: 'plugin' }>,
	id: string,
): PluginGraphVisualEdge {
	return Object.freeze({
		id,
		source: provider.id,
		target: consumer.id,
		mode: 'required' as const,
		effective: true,
		edge: Object.freeze({
			consumer: consumer.address,
			requirement: provider.address.definition,
			mode: 'required' as const,
			resolution: Object.freeze({
				state: 'resolved' as const,
				provider: provider.address,
				via: 'direct' as const,
			}),
			effective: true,
		}),
	})
}

function pointerEvent(type: string, clientX: number, clientY: number): MouseEvent {
	const event = new MouseEvent(type, {
		bubbles: true,
		cancelable: true,
		clientX,
		clientY,
		button: 0,
	})
	Object.defineProperties(event, {
		pointerId: { value: 1 },
		pointerType: { value: 'mouse' },
	})
	return event
}

function visualNode(
	exportName = 'KeyboardPlugin',
	label = 'Keyboard Plugin',
): Extract<PluginGraphVisualNode, { kind: 'plugin' }> {
	const address = {
		definition: {
			entry: { kind: 'package-root', packageName: '@fixture/renderer-interaction' },
			exportName,
		},
		variant: 'default',
	} as const satisfies PluginNodeAddress
	const graphNode = Object.freeze({
		status: graphStatus(address, label),
		effective: true,
	}) satisfies PluginDependencyGraphNode
	return Object.freeze({
		id: `plugin:${exportName}`,
		kind: 'plugin',
		address,
		label,
		reference: graphNode.status.reference,
		effective: true,
		node: graphNode,
	})
}

function graphStatus(address: PluginNodeAddress, label: string): PluginStatusSnapshot {
	const exportName = address.definition.exportName
	return {
		address,
		reference: `package:@fixture/renderer-interaction::${exportName}`,
		route: `v1/package/${exportName}/@fixture/renderer-interaction`,
		displayName: exportName,
		label: { title: label, text: label },
		rootExportName: exportName,
		autoStart: true,
		sessionIntent: 'inherit',
		desiredState: 'running',
		activationReason: 'auto-start',
		lifecycleState: 'running',
		availability: 'available',
		issues: [],
		execution: {
			kind: 'unreported',
			artifact: { kind: 'unreported' },
			update: { kind: 'unreported' },
		},
		recentUpdate: null,
	}
}
