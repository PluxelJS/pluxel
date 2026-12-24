// @vitest-environment jsdom

import { controlStatus } from '../fixtures/plugin-controls'
import { Actions, BorderNode, DockLocation, TabNode } from 'flexlayout-react'
import { formatPluginNodeRoute } from '@pluxel/core'
import { act, useEffect, useState, useMemo } from 'react'
import type { Root } from 'react-dom/client'
import { useRouter, type AnyRouter } from '@tanstack/react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkbenchLayoutEntry } from '@pluxel/workbench/client'
import { RightPane } from '../../src/app/plugins/detail/RightPane'
import {
	PluginScopeProvider,
	type PluginScopeContextValue,
} from '../../src/app/plugins/detail/context'
import { useOptionalWorkbenchDocument, useDocumentPlugin } from '../../src/app/workbench/document'
import { WorkspaceSession } from '../../src/app/workbench/session'
import { parsePluginDetailHref, buildPluginDetailHref } from '../../src/workbench/paths'
import {
	openDocument,
	prepareNativeWorkbenchDom,
	renderWorkspace,
} from '../fixtures/native-workbench'

const state = vi.hoisted(() => ({
	crashedRoute: '',
	details: false,
	entries: [] as WorkbenchLayoutEntry[],
	pages: new Map<string, { router: AnyRouter; refresh: () => void }>(),
	dependencies: vi.fn(),
}))
const mounted: Root[] = []
const workspaces: WorkspaceSession[] = []

vi.mock('../../src/app/workbench/PluginPanelDirectory', () => ({
	PluginPanelDirectory: () => null,
}))
vi.mock('../../src/app/log_viewer/LogsPage', () => ({ LogsPage: () => <p>全局日志</p> }))
vi.mock('../../src/app/plugins/detail/PluginScreen', () => ({ PluginScreen: PluginPage }))
vi.mock('../../src/app/router/screens/RouteErrorScreen', () => ({
	RouteErrorScreen: ({ onRetry }: { onRetry?: () => void }) => (
		<div role="alert">
			页面错误
			<button type="button" onClick={onRetry}>
				重试
			</button>
		</div>
	),
}))
vi.mock('../../src/app/workbench/WorkspaceNavigation', () => ({ WorkspaceNavigation: () => null }))
vi.mock('../../src/workbench/runtime', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../src/workbench/runtime')>()),
	useWorkbenchTabs: () => ({ entries: state.entries, snapshot: { layout: { revision: 1 } } }),
	useWorkbenchTargetSnapshot: () => ({ layout: { entries: state.entries, revision: 1 } }),
	useWorkbenchRuntime: () => ({ runningPluginsReady: false, runningPluginKeys: new Set() }),
	useResolvedWorkbenchRoute: () => ({ route: null, snapshot: null }),
	WorkbenchEntryView: () => <input aria-label="独立插件页面" defaultValue="entry draft" />,
}))
vi.mock('../../src/app/plugins/detail/controls/ActionBar', () => ({ ActionBar: () => null }))
vi.mock('../../src/app/log_viewer/LogPolicyPopover', () => ({
	LogPolicyPopover: () => <p>日志级别</p>,
}))
vi.mock('../../src/app/plugins/detail/cards/PluginRuntimeSummaryCard', () => ({
	PluginRuntimeSummaryCard: ({ status }: { status: { route: string } }) => (
		<p data-testid="scoped-info">{status.route}</p>
	),
}))
vi.mock('../../src/app/plugins/detail/usePluginDetail', () => ({
	usePluginDetail: (route: string) => ({
		status: controlStatus(parsePluginDetailHref(`/plugins/${route}`)!.target),
		dependencyGraph: { detail: null },
		refetch: async () => {},
	}),
}))
vi.mock('../../src/app/plugins/detail/cards/PluginDependencyDetailCard', () => ({
	PluginDependencyDetailCard: () => {
		state.dependencies()
		return <p>依赖管理</p>
	},
}))
vi.mock('../../src/app/router/workbench/WorkbenchRouteRenderer', () => ({
	WorkbenchRouteRenderer: () => <p>插件页面</p>,
}))
vi.mock('../../src/components', () => ({
	EmptyState: ({ title, description }: { title: string; description: string }) =>
		title === '暂无可配置项' ? (
			<input aria-label="配置状态" defaultValue="config draft" />
		) : (
			<p>
				{title} {description}
			</p>
		),
	ErrorState: () => null,
}))

function PluginPage({ pluginRoute }: { pluginRoute: string }) {
	const router = useRouter()
	const document = useOptionalWorkbenchDocument()!
	const owner = useMemo(
		() => parsePluginDetailHref(`/plugins/${pluginRoute}`)!.target,
		[pluginRoute],
	)
	useDocumentPlugin(owner)
	const [, refresh] = useState(0)
	useEffect(() => {
		state.pages.set(document.id, { router, refresh: () => refresh((value) => value + 1) })
		return () => {
			state.pages.delete(document.id)
		}
	}, [document.id, router])
	if (pluginRoute === state.crashedRoute) throw new Error('fixture plugin page failed')
	if (!state.details)
		return <input aria-label="插件表单" data-owner={pluginRoute} defaultValue={pluginRoute} />
	const value: PluginScopeContextValue = {
		dependencyGraph: { detail: null, isLoading: false, isStale: false },
		status: {
			...controlStatus(owner),
			execution: {
				kind: 'native',
				origin: 'fixed',
				artifact: { kind: 'application-bundle' },
				update: { kind: 'next-start' },
			},
		},
		refetch: async () => {},
	}
	return (
		<PluginScopeProvider value={value}>
			<RightPane config={{ loading: false, refetch: vi.fn() }} />
		</PluginScopeProvider>
	)
}

const firstRoute = 'v1/package/FirstPlugin/@fixture/first'
const secondRoute = 'v1/package/SecondPlugin/@fixture/second'
beforeEach(prepareNativeWorkbenchDom)
afterEach(async () => {
	await act(async () => {
		for (const root of mounted.splice(0)) root.unmount()
		for (const workspace of workspaces.splice(0)) await workspace.dispose()
	})
	document.body.replaceChildren()
	window.localStorage.clear()
	state.crashedRoute = ''
	state.entries = []
	state.details = false
	state.pages.clear()
	state.dependencies.mockClear()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})
async function mount() {
	const workspace = new WorkspaceSession({ basepath: '/' })
	workspaces.push(workspace)
	const { container, root } = await renderWorkspace(workspace)
	mounted.push(root)
	const content = (id: string) =>
		container.querySelector<HTMLElement>(`[data-worksplit-content="${id}"]`)!
	return { workspace, container, content }
}
describe('plugin state within native documents', () => {
	it('isolates a failed document and retries or navigates without disturbing another editor', async () => {
		const { workspace, content } = await mount()
		const first = await openDocument(workspace, `/plugins/${firstRoute}`)
		const input = content(first).querySelector('input')!
		input.value = 'unsaved healthy editor'
		const second = await openDocument(workspace, `/plugins/${secondRoute}`)
		const router = state.pages.get(second)!.router
		const report = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
		state.crashedRoute = secondRoute
		await act(async () => state.pages.get(second)!.refresh())
		expect(content(second).querySelector('[role="alert"]')).not.toBeNull()
		expect(content(first).querySelector('input')).toBe(input)
		expect(input.value).toBe('unsaved healthy editor')
		state.crashedRoute = ''
		await act(async () =>
			content(second).querySelector<HTMLButtonElement>('[role="alert"] button')!.click(),
		)
		expect(content(second).querySelector('[role="alert"]')).toBeNull()
		expect(content(first).querySelector('input')).toBe(input)
		state.crashedRoute = secondRoute
		await act(async () => state.pages.get(second)!.refresh())
		await act(async () => {
			await router.navigate({ to: '/logs' })
		})
		expect(content(second).querySelector('[role="alert"]')).toBeNull()
		expect(content(first).querySelector('input')).toBe(input)
		expect(input.value).toBe('unsaved healthy editor')
		expect(report).toHaveBeenCalled()
	})

	it('keeps canonical plugins and forks in separate document owners', async () => {
		const { workspace, content } = await mount()
		const first = await openDocument(workspace, `/plugins/${firstRoute}`)
		const firstInput = content(first).querySelector('input')!
		firstInput.value = 'first draft'
		const forkRoute = formatPluginNodeRoute({
			definition: {
				entry: { kind: 'package-root', packageName: '@fixture/first' },
				exportName: 'FirstPlugin',
			},
			variant: 'fork',
			forkId: 'secondary',
		})
		const fork = await openDocument(workspace, `/plugins/${forkRoute}`)
		const second = await openDocument(workspace, `/plugins/${secondRoute}`)
		expect(new Set([first, fork, second]).size).toBe(3)
		expect(content(fork).querySelector('input')?.value).toBe(forkRoute)
		expect(content(second).querySelector('input')?.value).toBe(secondRoute)
		expect(await openDocument(workspace, `/plugins/${firstRoute}`)).toBe(first)
		expect(content(first).querySelector('input')).toBe(firstInput)
		expect(firstInput.value).toBe('first draft')
	})

	it('renders a published tab entry directly inside plugin DocumentTabs and reports a removed entry explicitly', async () => {
		state.details = true
		const owner = parsePluginDetailHref(`/plugins/${firstRoute}`)!.target
		state.entries = [
			{
				descriptor: { kind: 'view', owner: owner.definition, key: 'version' },
				target: { node: owner, displayName: 'FirstPlugin' },
				renderer: owner,
				definitionRevisions: { target: 1, renderer: 1 },
				placement: { kind: 'tab', label: 'Version', order: 0 },
				federatedViewUnavailable: { reason: 'failed', message: 'Fixture renderer unavailable' },
			},
		]
		const { workspace, content } = await mount()
		const first = await openDocument(workspace, `/plugins/${firstRoute}`)
		const versionTab = [...content(first).querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
			(element) => element.textContent === 'Version',
		)!
		expect(versionTab).toBeDefined()
		await act(async () => {
			versionTab.click()
			await vi.waitFor(() =>
				expect(workspace.workbench.getActiveDocument()!.href).toBe(
					`${buildPluginDetailHref(owner)}?entry=version`,
				),
			)
		})
		const entry = workspace.workbench.getActiveDocument()!
		expect(entry.id).toBe(first)
		expect(content(entry.id).querySelector('[aria-label="独立插件页面"]')).not.toBeNull()
		expect(content(entry.id).querySelectorAll('[role="tab"]').length).toBeGreaterThanOrEqual(3)
		state.entries = []
		await act(async () => state.pages.get(entry.id)!.refresh())
		expect(content(entry.id).textContent).toContain('入口不可用')
		expect(content(entry.id).textContent).toContain('version')
		expect(
			[...content(entry.id).querySelectorAll<HTMLButtonElement>('[role="tab"]')].some(
				(element) => element.textContent === '插件配置',
			),
		).toBe(true)
	})

	it('keeps fixed native tool nodes and rejects closing or moving them into documents', async () => {
		const { workspace } = await mount()
		const initial = workspace.workbench.model
		const inspector = initial.getNodeById('plugin-inspector') as TabNode
		expect(inspector.getParent()!.getId()).toBe('border_right')
		expect(inspector.isEnableClose()).toBe(false)
		expect(inspector.isEnableDrag()).toBe(false)
		expect(
			(initial.getNodeById('border_bottom') as BorderNode).getChildren().map((n) => n.getId()),
		).toEqual(['console-logs'])
		const first = await openDocument(workspace, `/plugins/${firstRoute}`)
		const documentContainer = workspace.workbench.getDocument(first)!.containerId!
		for (const id of ['navigation', 'plugin-inspector']) {
			await act(async () => {
				expect(await workspace.workbench.dispatch(Actions.deleteTab(id))).toMatchObject({
					status: 'denied',
				})
				expect(
					await workspace.workbench.dispatch(
						Actions.moveNode(id, documentContainer, DockLocation.CENTER, -1),
					),
				).toMatchObject({ status: 'denied' })
			})
		}
		for (const target of ['border_bottom', 'border_left', 'border_right']) {
			await act(async () => {
				expect(
					await workspace.workbench.dispatch(
						Actions.moveNode(first, target, DockLocation.CENTER, -1),
					),
				).toMatchObject({ status: 'denied' })
			})
		}
		expect(workspace.workbench.getDocument(first)?.containerId).toBe(documentContainer)
		expect(
			(workspace.workbench.model.getNodeById('plugin-inspector') as TabNode).getParent()!.getId(),
		).toBe('border_right')
	})

	it('releases the right inspector when collapsed, retaining size and document drafts', async () => {
		const { workspace, container, content } = await mount()
		const first = await openDocument(workspace, `/plugins/${firstRoute}`)
		const input = content(first).querySelector<HTMLInputElement>('input')!
		input.value = 'kept draft'
		await act(async () => workspace.toggleBorder('right'))
		const inspector = content('plugin-inspector')
		expect(container.querySelector('[data-testid="scoped-info"]')?.textContent).toBe(firstRoute)
		expect(inspector.textContent).toContain('依赖管理')
		await act(async () => {
			await workspace.workbench.dispatch(Actions.adjustBorderSplit('border_right', 400))
			await workspace.toggleBorder('right')
		})
		const right = () => workspace.workbench.model.getNodeById('border_right') as BorderNode
		expect(right().isShowing()).toBe(true)
		expect(right().getSelected()).toBe(-1)
		expect(right().getSize()).toBe(400)
		expect(container.querySelector('[data-testid="scoped-info"]')).toBeNull()
		await openDocument(workspace, `/plugins/${secondRoute}`)
		await act(async () => workspace.toggleBorder('right'))
		expect(right().getSize()).toBe(400)
		expect(container.querySelector('[data-testid="scoped-info"]')?.textContent).toBe(secondRoute)
		expect(content(first).querySelector('input')).toBe(input)
		expect(input.value).toBe('kept draft')
	})

	it('follows the active plugin and fork, preserves context on tool focus, suspends when hidden, and hands off to bottom console logs', async () => {
		const { workspace, container, content } = await mount()
		const first = await openDocument(workspace, `/plugins/${firstRoute}`)
		const firstInput = content(first).querySelector<HTMLInputElement>('input')!
		firstInput.value = 'kept draft'
		const info = () => container.querySelector('[data-testid="scoped-info"]')?.textContent
		const bottom = () => workspace.workbench.model.getNodeById('border_bottom') as BorderNode
		expect(info()).toBeUndefined()
		expect(bottom().getSelected()).toBe(-1)
		await act(async () => workspace.toggleBorder('right'))
		const inspector = content('plugin-inspector')
		expect(inspector.querySelector('[role="tablist"]')).toBeNull()
		expect(info()).toBe(firstRoute)
		expect(inspector.textContent).toContain('日志级别')
		const consoleLogsButton = [...inspector.querySelectorAll<HTMLButtonElement>('button')].find(
			(button) => button.textContent?.includes('底栏日志'),
		)!
		expect(consoleLogsButton).toBeDefined()
		await act(async () => {
			consoleLogsButton.click()
		})
		expect(bottom().isShowing()).toBe(true)
		expect(bottom().getSelectedNode()?.getId()).toBe('console-logs')
		const other = await openDocument(workspace, `/plugins/${secondRoute}`)
		expect(bottom().getSelectedNode()?.getId()).toBe('console-logs')
		expect(info()).toBe(secondRoute)
		await act(async () => {
			workspace.workbench.activate('plugin-inspector')
		})
		expect(workspace.workbench.getActiveDocument()?.id).toBe(other)
		expect(info()).toBe(secondRoute)
		await act(async () => workspace.toggleBorder('right'))
		expect(info()).toBeUndefined()
		await act(async () => {
			workspace.workbench.activate(first)
			await workspace.syncWorkspacePanels()
		})
		expect(info()).toBeUndefined()
		await act(async () => workspace.toggleBorder('right'))
		expect(info()).toBe(firstRoute)
		expect(firstInput.value).toBe('kept draft')
		const forkOwner = {
			...parsePluginDetailHref(`/plugins/${firstRoute}`)!.target,
			variant: 'fork' as const,
			forkId: 'east',
		}
		const forkRoute = formatPluginNodeRoute(forkOwner)
		await openDocument(workspace, `/plugins/${forkRoute}`)
		expect(info()).toBe(forkRoute)
		await act(async () => workspace.toggleBorder('right'))
		expect(info()).toBeUndefined()
		await act(async () => workspace.toggleBorder('right'))
		expect(info()).toBe(forkRoute)
	})

	it('places a default tab before Config, selects it on bare plugin detail, and keeps Config in the same document', async () => {
		const owner = parsePluginDetailHref(`/plugins/${firstRoute}`)!.target
		state.details = true
		state.entries = [
			{
				descriptor: { kind: 'view', owner: owner.definition, key: 'accounts' },
				target: { node: owner, displayName: 'First' },
				renderer: owner,
				definitionRevisions: { target: 1, renderer: 1 },
				placement: { kind: 'tab', label: '账号管理', default: true, order: 0 },
				federatedViewRef: {
					profile: 1,
					producer: 'p',
					buildRevision: 'r1',
					manifestUrl: '/mf-manifest.json',
					expose: './views/accounts',
					descriptor: { kind: 'view', owner: owner.definition, key: 'accounts' },
				},
			},
			{
				descriptor: { kind: 'view', owner: owner.definition, key: 'extra' },
				target: { node: owner, displayName: 'First' },
				renderer: owner,
				definitionRevisions: { target: 1, renderer: 1 },
				placement: { kind: 'tab', label: '更多', order: 10 },
				federatedViewRef: {
					profile: 1,
					producer: 'p',
					buildRevision: 'r1',
					manifestUrl: '/mf-manifest.json',
					expose: './views/extra',
					descriptor: { kind: 'view', owner: owner.definition, key: 'extra' },
				},
			},
		]
		const { workspace, content } = await mount()
		const docId = await openDocument(workspace, `/plugins/${firstRoute}`)
		const tabs = () =>
			[...content(docId).querySelectorAll<HTMLButtonElement>('[role="tab"]')].map((tab) => ({
				label: tab.textContent?.trim(),
				selected: tab.getAttribute('aria-selected') === 'true',
				el: tab,
			}))
		expect(tabs().map(({ label }) => label)).toEqual(['账号管理', '插件配置', '更多', '出站 HTTP'])
		expect(tabs()[0]!.selected).toBe(true)
		expect(content(docId).querySelector('input[aria-label="独立插件页面"]')).not.toBeNull()

		// Switching to explicit Config stays in the same document and renders Config
		await act(async () => {
			tabs()[1]!.el.click()
		})
		expect(tabs()[1]!.selected).toBe(true)
		expect(content(docId).querySelector('input[aria-label="配置状态"]')).not.toBeNull()
		expect(await openDocument(workspace, buildPluginDetailHref(owner))).toBe(docId)

		// Switching back to default tab shows the entry again
		await act(async () => {
			tabs()[0]!.el.click()
		})
		expect(tabs()[0]!.selected).toBe(true)
		expect(content(docId).querySelector('input[aria-label="独立插件页面"]')).not.toBeNull()
	})
})
