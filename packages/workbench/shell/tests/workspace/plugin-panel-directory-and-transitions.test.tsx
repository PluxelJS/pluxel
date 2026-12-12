// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import type { PluginNodeAddress } from '@pluxel/core'
import type { WorkbenchLayoutEntry } from '@pluxel/workbench/client'
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	RouterProvider,
} from '@tanstack/react-router'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Route as StandaloneRoute } from '../../src/app/router/routes/_standalone.workbench-standalone.$pluginName.$'
import { Route as ShellRoute } from '../../src/app/router/routes/_workbench.workbench.$pluginName.$'
import { PluginPanelDirectory } from '../../src/app/workbench/PluginPanelDirectory'
import { WorkspaceNavigation } from '../../src/app/workbench/WorkspaceNavigation'
import { WorkbenchNavigationProvider } from '../../src/app/workbench/context'
import { compileWorkbenchSnapshot } from '../../src/workbench/client-snapshot'
import {
	buildWorkbenchHref,
	getWorkbenchFrame,
	WORKBENCH_ROUTE_PREFIX,
	WORKBENCH_STANDALONE_ROUTE_PREFIX,
} from '../../src/workbench/paths'
import { prepareNativeWorkbenchDom } from '../fixtures/native-workbench'

const fixture = vi.hoisted(() => ({
	session: null as any,
	target: null as any,
	global: null as any,
	running: true,
}))

vi.mock('../../src/app/workbench/workspaceContext', () => ({
	useOptionalWorkspaceSession: () => fixture.session,
}))
vi.mock('@worksplit/react', async (importOriginal) => ({
	...(await importOriginal<typeof import('@worksplit/react')>()),
	useWorkbenchState: (_workbench: unknown, select: (state: unknown) => unknown) =>
		select({ activeDocumentId: 'doc', revision: 1 }),
}))
vi.mock('../../src/workbench/runtime', () => ({
	useWorkbenchTargetSnapshot: (owner: unknown) => (owner ? fixture.target : fixture.global),
	useWorkbenchRuntime: () => ({
		runningPluginsReady: !fixture.running,
		runningPluginKeys: new Set(),
	}),
	useResolvedWorkbenchRoute: () => ({ route: undefined, snapshot: {} }),
}))
vi.mock('../../src/app/plugins/pluginOverview', () => ({
	usePluginOverview: () => ({ overview: { status: { statuses: [] } } }),
}))
vi.mock('../../src/app/router/workbench/WorkbenchRouteRenderer', () => ({
	WorkbenchRouteRenderer: ({ displayPath }: { displayPath: string }) => <p>{displayPath}</p>,
}))

const roots: Root[] = []

afterEach(async () => {
	await act(async () => {
		for (const root of roots.splice(0)) root.unmount()
	})
	document.body.replaceChildren()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

describe('current plugin extension discovery', () => {
	const owner: PluginNodeAddress = {
		definition: { entry: { kind: 'package-root', packageName: '@test/bots' }, exportName: 'Bots' },
		variant: 'fork',
		forkId: 'east',
	}

	function panel(key: string, label: string, node = owner): WorkbenchLayoutEntry {
		const descriptor = { kind: 'content' as const, owner: owner.definition, key }
		return {
			descriptor,
			target: { node, displayName: 'Bot workspace' },
			definitionRevisions: { target: 1 },
			placement: { kind: 'panel', region: 'left', label, order: 0 },
			contentRef: { profile: 1, digest: 'test', descriptor },
		}
	}

	const bots = panel('bots', '机器人列表')

	beforeEach(() => {
		prepareNativeWorkbenchDom()
		fixture.running = true
		fixture.session = {
			workbench: {},
			documents: new Map([['doc', { plugin: owner }]]),
			subscribeContentState: () => () => {},
			getContentRevision: () => 0,
			isPanelOpen: vi.fn(() => false),
			openPanel: vi.fn(async () => {}),
			report: vi.fn(),
		}
		fixture.target = compileWorkbenchSnapshot(owner, {
			profile: 1,
			revision: 1,
			target: { node: owner, displayName: 'Bot workspace' },
			entries: [bots, panel('other', '其他实例', { ...owner, forkId: 'west' })],
		})
		fixture.global = compileWorkbenchSnapshot(null, {
			profile: 1,
			revision: 1,
			target: null,
			entries: [],
		})
	})

	async function render(content: ReactNode) {
		const container = document.body.appendChild(document.createElement('div'))
		const root = createRoot(container)
		roots.push(root)
		await act(async () =>
			root.render(
				<MantineProvider env="test">
					<WorkbenchNavigationProvider value={{ navigate: vi.fn(), openTab: vi.fn() }}>
						{content}
					</WorkbenchNavigationProvider>
				</MantineProvider>,
			),
		)
		return container
	}

	it('lists only exact owner declarations without opening them and routes explicit opens to the session', async () => {
		const container = await render(<PluginPanelDirectory />)
		expect(container.textContent).toContain('机器人列表')
		expect(container.textContent).not.toContain('其他实例')
		expect(fixture.session.openPanel).not.toHaveBeenCalled()
		await act(async () =>
			container.querySelector<HTMLButtonElement>('[aria-label="打开 机器人列表"]')!.click(),
		)
		expect(fixture.session.openPanel).toHaveBeenCalledExactlyOnceWith(bots)
	})

	it('shows opened and unavailable state, without inventing declarations for stopped owners', async () => {
		fixture.session.isPanelOpen.mockReturnValue(true)
		fixture.running = false
		const container = await render(<PluginPanelDirectory />)
		expect(container.textContent).toContain('已打开')
		expect(container.querySelector<HTMLButtonElement>('button')?.disabled).toBe(true)
		expect(container.textContent).toContain('插件未运行')
	})

	it('does not show a directory without an active plugin owner', async () => {
		fixture.session.documents.clear()
		const container = await render(<PluginPanelDirectory />)
		expect(container.querySelector('[aria-label="插件扩展"]')).toBeNull()
	})

	it('omits the directory after a successful empty read', async () => {
		fixture.target = compileWorkbenchSnapshot(owner, {
			profile: 1,
			revision: 2,
			target: { node: owner, displayName: 'Bot workspace' },
			entries: [],
		})
		const container = await render(<PluginPanelDirectory />)
		expect(container.querySelector('[aria-label="插件扩展"]')).toBeNull()
	})

	it('finds current plugin panels in the official search and opens on Enter without document navigation', async () => {
		const chosen = vi.fn()
		const container = await render(<WorkspaceNavigation onChosen={chosen} />)
		const input = container.querySelector<HTMLInputElement>('input[aria-label="查找工作区入口"]')!
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
				input,
				'机器人',
			)
			input.dispatchEvent(new Event('input', { bubbles: true }))
		})
		expect(container.textContent).toContain('机器人列表')
		expect(container.textContent).not.toContain('没有匹配的入口')
		await act(async () =>
			input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
		)
		expect(fixture.session.openPanel).toHaveBeenCalledExactlyOnceWith(bots)
		expect(chosen).toHaveBeenCalledOnce()
	})

	it('keeps the standalone search usable without a WorkspaceSession provider', async () => {
		fixture.session = null
		const container = await render(<WorkspaceNavigation />)
		expect(container.textContent).toContain('首页')
		expect(container.textContent).not.toContain('当前插件扩展')
	})
})

describe('workbench route transitions', () => {
	beforeEach(prepareNativeWorkbenchDom)

	it.each(
		[WORKBENCH_ROUTE_PREFIX, WORKBENCH_STANDALONE_ROUTE_PREFIX].flatMap((prefix) =>
			['/', '/__pluxel/workbench'].map((basepath) => ({ prefix, basepath })),
		),
	)(
		'keeps the matched $prefix pathname under $basepath while another route is loading',
		async ({ prefix, basepath }) => {
			const target = {
				definition: {
					entry: { kind: 'package-root' as const, packageName: '@test/transition' },
					exportName: 'Transition',
				},
				variant: 'default' as const,
			}
			const href = buildWorkbenchHref(target, '/settings', getWorkbenchFrame(prefix))
			let finishLoading!: () => void
			const loading = new Promise<void>((resolve) => {
				finishLoading = resolve
			})
			const route = createRootRoute({ component: Outlet })
			const fileRoute = prefix === WORKBENCH_ROUTE_PREFIX ? ShellRoute : StandaloneRoute
			const pluginRoute = createRoute({
				getParentRoute: () => route,
				path: `${prefix}/$pluginName/$`,
				beforeLoad: fileRoute.options.beforeLoad as Parameters<
					typeof createRoute<unknown, typeof route, string>
				>[0]['beforeLoad'],
				component: fileRoute.options.component,
			})
			const appsRoute = createRoute({
				getParentRoute: () => route,
				path: '/apps',
				loader: () => loading,
				component: () => <p>Applications</p>,
			})
			const router = createRouter({
				routeTree: route.addChildren([pluginRoute, appsRoute]),
				history: createMemoryHistory({
					initialEntries: [basepath === '/' ? href : `${basepath}${href}`],
				}),
				basepath,
				defaultPendingMs: 60_000,
			})
			const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
			const container = document.body.appendChild(document.createElement('div'))
			const root = createRoot(container)
			roots.push(root)
			await act(async () => {
				root.render(
					<MantineProvider env="test">
						<div data-testid="route-outlet">
							<RouterProvider router={router} />
						</div>
					</MantineProvider>,
				)
				await router.load()
			})
			const outlet = container.querySelector('[data-testid="route-outlet"]')!
			expect(outlet.textContent).toBe(href)
			let navigation: Promise<void> | undefined
			try {
				await act(async () => {
					navigation = router.navigate({ to: '/apps' })
					await Promise.resolve()
				})
				expect(router.state.location.pathname).toBe('/apps')
				expect(outlet.textContent).toBe(href)
				expect(report).not.toHaveBeenCalled()
			} finally {
				await act(async () => {
					finishLoading()
					await navigation
				})
			}
			expect(outlet.textContent).toBe('Applications')
			expect(report).not.toHaveBeenCalled()
		},
	)
})
