// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import { formatPluginNodeRoute, type PluginNodeAddress } from '@pluxel/core'
import type { PluginCatalogSection } from '@pluxel/services/management/client'
import type { WorkbenchEntryLink } from '@pluxel/workbench'
import type {
	WorkbenchContentLayoutEntry,
	WorkbenchLayout,
	WorkbenchLayoutEntry,
} from '@pluxel/workbench/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Workbench } from '@worksplit/react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ActivityRail } from '../../src/app/workbench/ActivityRail'
import { PinnedApplications } from '../../src/app/workbench/PinnedApplications'
import {
	WorkspaceNavigation,
	type WorkspaceCommand,
} from '../../src/app/workbench/WorkspaceNavigation'
import { WorkbenchNavigationProvider } from '../../src/app/workbench/context'
import { WorkspaceSession } from '../../src/app/workbench/session'
import {
	WorkspacePersistence,
	WorkspaceRestoreError,
	WorkspaceSnapshotStorage,
	workspaceStorageKey,
} from '../../src/app/workbench/snapshot'
import { RuntimeManagementClientProvider, type RuntimeManagementClient } from '../../src/runtime'
import {
	compileWorkbenchSnapshot,
	type WorkbenchTargetSnapshot,
} from '../../src/workbench/client-snapshot'
import { resolveWorkbenchEntryLink, sidebarShortcutId } from '../../src/workbench/entry-link'
import {
	buildPluginDetailHref,
	buildPluginLogsHref,
	buildWorkbenchHref,
} from '../../src/workbench/paths'
import { prepareNativeWorkbenchDom, renderWorkspace } from '../fixtures/native-workbench'

const source = vi.hoisted(() => ({
	snapshot: undefined as WorkbenchTargetSnapshot | undefined,
	overview: null as unknown,
}))

vi.mock('../../src/workbench/runtime', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../src/workbench/runtime')>()),
	useWorkbenchTargetSnapshot: () => source.snapshot,
}))
vi.mock('../../src/app/plugins/pluginOverview', () => ({
	usePluginOverview: () => ({ overview: source.overview, isLoading: false }),
}))
vi.mock('../../src/app/log_viewer/LogPreview', () => ({ LogPreview: () => null }))
vi.mock('../../src/app/log_viewer/LogsPage', () => ({
	LogsPage: () => <div>Sidebar preference document</div>,
}))
vi.mock('@mantine/modals', async (importOriginal) => ({
	...(await importOriginal<typeof import('@mantine/modals')>()),
	openConfirmModal: ({ onConfirm }: { onConfirm: () => void }) => onConfirm(),
}))

const roots = new Set<Root>()
const sessions = new Set<WorkspaceSession>()

afterEach(async () => {
	await act(async () => {
		for (const root of roots) root.unmount()
		roots.clear()
		for (const session of sessions) await session.dispose()
		sessions.clear()
	})
	document.body.replaceChildren()
	window.localStorage.clear()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
	vi.useRealTimers()
})

describe('workspace entry discovery', () => {
	const owner: PluginNodeAddress = {
		definition: {
			entry: { kind: 'package-root', packageName: '@test/accounts' },
			exportName: 'Accounts',
		},
		variant: 'fork',
		forkId: 'east',
	}

	function entry(key: string, placement: WorkbenchLayoutEntry['placement']): WorkbenchLayoutEntry {
		const descriptor = { kind: 'view' as const, owner: owner.definition, key }
		return {
			descriptor,
			target: { node: owner, displayName: 'Accounts East' },
			renderer: owner,
			definitionRevisions: { target: 1, renderer: 1 },
			placement,
			federatedViewRef: {
				profile: 1,
				producer: 'fixture',
				buildRevision: 'v1',
				manifestUrl: '/manifest.json',
				expose: './views/fixture',
				descriptor,
			},
		}
	}

	const entries = [
		entry('tab reports', {
			kind: 'tab',
			label: '报表',
			group: { id: 'tools', label: '业务工具' },
			order: 0,
		}),
		entry('accounts', {
			kind: 'route',
			path: '/accounts',
			title: '账户目录',
			frame: 'shell',
			order: 1,
		}),
		entry('detail', {
			kind: 'route',
			path: '/accounts/:id',
			title: '账户详情',
			frame: 'shell',
			order: 2,
		}),
		entry('signin', {
			kind: 'route',
			path: '/signin',
			title: '登录窗口',
			frame: 'standalone',
			order: 3,
		}),
		entry('reserved', {
			kind: 'route',
			path: '/logs',
			title: '插件日志',
			frame: 'shell',
			order: 4,
		}),
	]

	function setOverview(sections: readonly PluginCatalogSection[] = []) {
		source.overview = {
			sections,
			status: {
				statuses: [
					{
						address: owner,
						route: formatPluginNodeRoute(owner),
						label: 'Accounts East config',
						lifecycleState: 'running',
						desiredState: 'running',
						availability: 'available',
						issues: [],
					},
					{
						address: { ...owner, variant: 'fork', forkId: 'west' },
						route: formatPluginNodeRoute({ ...owner, variant: 'fork', forkId: 'west' }),
						label: 'Accounts West config',
						lifecycleState: 'stopped',
						desiredState: 'stopped',
						availability: 'available',
						issues: [],
					},
					{
						address: { ...owner, variant: 'fork', forkId: 'north' },
						route: formatPluginNodeRoute({ ...owner, variant: 'fork', forkId: 'north' }),
						label: 'Accounts North config',
						lifecycleState: 'running',
						desiredState: 'running',
						availability: 'available',
						issues: [],
					},
				],
			},
		}
	}

	beforeEach(() => {
		prepareNativeWorkbenchDom()
		setOverview([])
		source.snapshot = compileWorkbenchSnapshot(null, {
			profile: 1,
			revision: 1,
			target: null,
			entries,
		})
	})

	async function renderNavigation(
		mode?: 'publications' | 'all',
		activePluginRoute?: string,
		activeEntryKey?: string,
		commands?: readonly WorkspaceCommand[],
		autofocus?: boolean,
	) {
		const chosen = vi.fn()
		const navigate = vi.fn()
		const openTab = vi.fn()
		const showNavigation = vi.fn()
		const container = document.body.appendChild(document.createElement('div'))
		const root = createRoot(container)
		roots.add(root)
		await act(async () =>
			root.render(
				<MantineProvider env="test">
					<WorkbenchNavigationProvider value={{ navigate, openTab }}>
						<WorkspaceNavigation
							mode={mode}
							activePluginRoute={activePluginRoute}
							activeEntryKey={activeEntryKey}
							onShowNavigation={showNavigation}
							commands={commands}
							autofocus={autofocus}
							onChosen={chosen}
						/>
					</WorkbenchNavigationProvider>
				</MantineProvider>,
			),
		)
		return { container, navigate, openTab, showNavigation, chosen }
	}

	function button(label: string, exact = false) {
		const result = [...document.querySelectorAll<HTMLButtonElement>('button')].find((element) =>
			exact ? element.textContent === label : element.textContent?.startsWith(label),
		)
		if (!result) throw new Error(`Navigation entry ${label} is missing`)
		return result
	}

	async function click(element: HTMLElement) {
		await act(async () => element.click())
	}

	async function input(element: HTMLInputElement, value: string) {
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
				element,
				value,
			)
			element.dispatchEvent(new Event('input', { bubbles: true }))
		})
	}

	it('focuses the command palette input before mounting results', async () => {
		const countRowsAtFocus = vi.fn(
			() => document.querySelectorAll('.plx-workspace-navigation__link').length,
		)
		document.addEventListener('focusin', countRowsAtFocus, { once: true })
		try {
			const { container, navigate } = await renderNavigation(
				'all',
				undefined,
				undefined,
				undefined,
				true,
			)
			const query = container.querySelector<HTMLInputElement>('[aria-label="查找工作区入口"]')!
			expect(document.activeElement).toBe(query)
			expect(countRowsAtFocus).toHaveReturnedWith(0)
			expect(button('Accounts East config').title).toContain('Accounts East config')
			await input(query, 'Accounts West config')
			await act(async () =>
				query.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
			)
			expect(navigate).toHaveBeenCalledWith(buildPluginDetailHref({ ...owner, forkId: 'west' }))
		} finally {
			document.removeEventListener('focusin', countRowsAtFocus)
		}
	})

	it('navigates official and published entries in the current document without copy controls', async () => {
		const { container, navigate, openTab } = await renderNavigation()
		for (const name of ['首页', '应用', '插件管理', '日志', '认证与安全', '安全审计', '依赖图'])
			expect(button(name)).toBeDefined()
		expect(container.querySelector('[aria-label*="副本"]')).toBeNull()
		for (const [label, path] of [
			['首页', '/'],
			['报表', `${buildPluginDetailHref(owner)}?entry=tab%20reports`],
			['账户目录', '/accounts'],
			['登录窗口', '/signin'],
		]) {
			await click(button(label))
			expect(navigate).toHaveBeenLastCalledWith(path)
		}
		expect(openTab).not.toHaveBeenCalled()
	})

	it('includes status-grouped plugin results in global search and opens the current document', async () => {
		const { container, navigate, openTab } = await renderNavigation(
			'all',
			formatPluginNodeRoute(owner),
		)
		expect(button('Accounts East config').getAttribute('aria-current')).toBe('page')
		expect(button('Accounts West config').hasAttribute('aria-current')).toBe(false)
		const running = container.querySelector('[role="group"][aria-label="运行中"]')!
		expect(
			[...running.querySelectorAll('.plx-workspace-navigation__link')].map(
				(item) => item.textContent,
			),
		).toEqual(['Accounts East config运行中', 'Accounts North config运行中'])
		await click(button('Accounts East config'))
		expect(navigate).toHaveBeenLastCalledWith(buildPluginDetailHref(owner))
		await input(container.querySelector<HTMLInputElement>('[aria-label="查找工作区入口"]')!, 'West')
		expect(container.textContent).not.toContain('Accounts East config')
		expect(button('Accounts West config')).toBeDefined()
		expect(openTab).not.toHaveBeenCalled()
	})

	it('groups published pages by owner and category, honors navigation labels, and excludes unlisted routes', async () => {
		const published = entry('accounts-navigation', {
			kind: 'route',
			path: '/accounts-index',
			title: '账户目录文档',
			navigation: { label: '账户入口', group: { id: 'tools', label: '业务工具' } },
			frame: 'shell',
			order: 1,
		})
		const secondOwner: PluginNodeAddress = { ...owner, variant: 'fork', forkId: 'west' }
		const secondEntry = {
			...entry('west-tab', { kind: 'tab', label: '西区账户', order: 3 }),
			target: { node: secondOwner, displayName: 'Accounts West' },
		}
		source.snapshot = compileWorkbenchSnapshot(null, {
			profile: 1,
			revision: 2,
			target: null,
			entries: [...entries, published, secondEntry],
		})
		const { container, navigate, openTab } = await renderNavigation(
			'publications',
			formatPluginNodeRoute(owner),
			'tab reports',
		)
		const east = container.querySelector('[role="group"][aria-label="Accounts East · 业务工具"]')!
		expect(east.textContent).toContain('报表')
		expect(east.textContent).toContain('账户入口')
		const west = container.querySelector('[role="group"][aria-label="Accounts West"]')!
		expect(west.textContent).toContain('西区账户')
		expect(west.textContent).not.toContain('报表')
		expect(button('报表').getAttribute('aria-current')).toBe('page')
		expect(button('账户入口').hasAttribute('aria-current')).toBe(false)
		expect(button('西区账户').hasAttribute('aria-current')).toBe(false)
		for (const name of [
			'首页',
			'认证与安全',
			'账户详情',
			'登录窗口',
			'Accounts East config',
			'插件目录',
		])
			expect(container.textContent).not.toContain(name)
		expect(container.querySelector('[aria-label="账户目录：在新标签打开副本"]')).toBeNull()
		await click(button('账户入口'))
		expect(navigate).toHaveBeenLastCalledWith('/accounts-index')
		expect(openTab).not.toHaveBeenCalled()
		await click(button('西区账户'))
		expect(navigate).toHaveBeenLastCalledWith(
			`${buildPluginDetailHref(secondOwner)}?entry=west-tab`,
		)
		const query = container.querySelector<HTMLInputElement>('[aria-label="查找应用"]')!
		await input(query, '账户入口')
		expect(button('账户入口')).toBeDefined()
		expect(container.textContent).not.toContain('西区账户')
		await act(async () =>
			query.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
		)
		expect(navigate).toHaveBeenLastCalledWith('/accounts-index')
	})

	it('temporarily expands matching groups during search and keeps the manual collapsed preference', async () => {
		const { container } = await renderNavigation('publications')
		const group = container.querySelector('[role="group"][aria-label="Accounts East · 业务工具"]')!
		const heading = group.querySelector<HTMLButtonElement>('[aria-expanded]')!
		await click(heading)
		expect(heading.getAttribute('aria-expanded')).toBe('false')
		expect(group.querySelector<HTMLElement>('.plx-workspace-navigation__rows')!.hidden).toBe(true)
		const query = container.querySelector<HTMLInputElement>('[aria-label="查找应用"]')!
		await input(query, 'East')
		expect(heading.getAttribute('aria-expanded')).toBe('true')
		expect(group.querySelector<HTMLElement>('.plx-workspace-navigation__rows')!.hidden).toBe(false)
		const current = button('报表')
		expect(current.getAttribute('title')).toBeNull()
		expect(current.getAttribute('aria-label')).toBe('报表')
		await input(query, '')
		expect(heading.getAttribute('aria-expanded')).toBe('false')
	})

	it('projects plugin groups in catalog order and searches them without mixing their owners', async () => {
		const west: PluginNodeAddress = { ...owner, forkId: 'west' }
		const infrastructure: PluginNodeAddress = {
			variant: 'default',
			definition: { ...owner.definition, exportName: 'Infrastructure' },
		}
		const standalone: PluginNodeAddress = {
			variant: 'default',
			definition: { ...owner.definition, exportName: 'Standalone' },
		}
		setOverview([
			{
				sectionId: 'manual:infra',
				name: '基础设施',
				basis: { kind: 'manual' },
				nodes: [infrastructure],
			},
			{
				sectionId: 'manual:business',
				name: '业务分组',
				basis: { kind: 'manual' },
				nodes: [west, owner],
			},
			{ sectionId: 'manual:empty', name: '空组', basis: { kind: 'manual' }, nodes: [] },
		])
		source.snapshot = compileWorkbenchSnapshot(null, {
			profile: 1,
			revision: 2,
			target: null,
			entries: [
				...entries,
				{
					...entry('west', { kind: 'tab', label: '西区账户', order: 0 }),
					target: { node: west, displayName: 'Accounts West' },
				},
				{
					...entry('infra', { kind: 'tab', label: '运行状态', order: 10 }),
					target: { node: infrastructure, displayName: 'Infrastructure' },
				},
				{
					...entry('standalone', { kind: 'tab', label: '独立工具', order: 20 }),
					target: { node: standalone, displayName: 'Standalone' },
				},
			],
		})
		const { container, navigate } = await renderNavigation('publications')
		const sections = () => [
			...container.querySelectorAll<HTMLElement>('section[data-catalog-section]'),
		]
		expect(sections().map((section) => section.getAttribute('aria-label'))).toEqual([
			'基础设施',
			'业务分组',
			'未分组',
		])
		expect(sections()[1]!.querySelector('[aria-label="Accounts East · 业务工具"]')).not.toBeNull()
		expect(
			[...sections()[1]!.querySelectorAll('.plx-workspace-navigation__link')].map((link) =>
				link.getAttribute('aria-label'),
			),
		).toEqual(['西区账户', '报表'])
		expect(sections()[1]!.textContent).toContain('Accounts West')
		expect(sections()[1]!.textContent).toContain('Accounts East')
		expect(sections()[2]!.textContent).toContain('独立工具')
		const query = container.querySelector<HTMLInputElement>('[aria-label="查找应用"]')!
		await click(sections()[0]!.querySelector<HTMLButtonElement>('[aria-expanded]')!)
		await act(async () => {
			query.focus()
			query.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
		})
		expect(document.activeElement).toBe(button('西区账户'))
		await input(query, '业务分组')
		expect(sections().map((section) => section.getAttribute('aria-label'))).toEqual(['业务分组'])
		await click(button('西区账户'))
		expect(navigate).toHaveBeenLastCalledWith(`${buildPluginDetailHref(west)}?entry=west`)
	})

	it('requires concrete local route parameters and keeps search/hash when navigating the current document', async () => {
		const { navigate, openTab } = await renderNavigation()
		await click(button('账户详情'))
		const path = document.querySelector<HTMLInputElement>('[role="dialog"] input')!
		const open = button('打开页面', true)
		expect(open.disabled).toBe(true)
		for (const invalid of [
			'/accounts/:id?view=grid',
			'/wrong/123',
			'//evil.example/accounts/123',
		]) {
			await input(path, invalid)
			expect(open.disabled).toBe(true)
		}
		await input(path, '/accounts/a%20b?view=grid#history')
		expect(open.disabled).toBe(false)
		await click(open)
		expect(navigate).toHaveBeenCalledExactlyOnceWith('/accounts/a%20b?view=grid#history')
		expect(openTab).not.toHaveBeenCalled()
	})

	it('lets search find publication groups and the closed navigation tool; Escape clears the query before closing a dialog', async () => {
		const { container, navigate, showNavigation } = await renderNavigation()
		const query = container.querySelector<HTMLInputElement>('[aria-label="查找工作区入口"]')!
		await input(query, '业务工具')
		expect(button('报表')).toBeDefined()
		expect(container.textContent).not.toContain('账户目录')
		const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
		await act(async () => query.dispatchEvent(escape))
		expect(escape.defaultPrevented).toBe(true)
		expect(query.value).toBe('')
		await input(query, 'navigation')
		await act(async () =>
			query.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
		)
		expect(showNavigation).toHaveBeenCalledOnce()
		expect(navigate).not.toHaveBeenCalled()
	})

	it('lists workspace commands, runs the first match on Enter and moves focus with arrow keys', async () => {
		const close = vi.fn()
		const reset = vi.fn()
		const commands: WorkspaceCommand[] = [
			{ id: 'close', label: '关闭活动文档', description: '文档', shortcut: 'Ctrl+W', run: close },
			{ id: 'disabled', label: '关闭所有文档', description: '文档', disabled: true, run: vi.fn() },
			{ id: 'reset', label: '恢复默认布局', description: '布局', keywords: 'reset', run: reset },
		]
		const { container, navigate, chosen } = await renderNavigation(
			undefined,
			undefined,
			undefined,
			commands,
		)
		expect(container.querySelector('[aria-label="工作区命令"]')?.textContent).toContain('Ctrl+W')
		const query = container.querySelector<HTMLInputElement>('[aria-label="查找工作区入口"]')!
		await input(query, 'reset')
		await act(async () =>
			query.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
		)
		expect(reset).toHaveBeenCalledOnce()
		expect(chosen).toHaveBeenCalledOnce()
		expect(navigate).not.toHaveBeenCalled()

		await input(query, '关闭')
		expect(button('关闭所有文档').disabled).toBe(true)
		const down = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
		await act(async () => query.dispatchEvent(down))
		expect(down.defaultPrevented).toBe(true)
		expect(document.activeElement).toBe(button('关闭活动文档'))
		await act(async () =>
			document.activeElement!.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
			),
		)
		expect(document.activeElement).toBe(button('关闭活动文档'))
		await act(async () =>
			document.activeElement!.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }),
			),
		)
		expect(document.activeElement).toBe(query)
		await click(button('关闭所有文档'))
		expect(close).not.toHaveBeenCalled()
	})

	it('exposes quick start, restart, and logs actions on command palette plugin rows without row navigation', async () => {
		const applyLifecycleCommands = vi.fn(async (commands: readonly unknown[]) => ({
			ok: true,
			status: 'applied',
			results: commands.map((command: any) => ({
				ok: true,
				address: command.address,
				control: { lifecycleState: 'running' },
				report: 'committed',
			})),
		}))
		const client = {
			plugins: { applyLifecycleCommands },
		} as unknown as RuntimeManagementClient
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		})
		const chosen = vi.fn()
		const navigate = vi.fn()
		const openTab = vi.fn()
		const container = document.body.appendChild(document.createElement('div'))
		const root = createRoot(container)
		roots.add(root)
		await act(async () =>
			root.render(
				<MantineProvider env="test">
					<QueryClientProvider client={queryClient}>
						<RuntimeManagementClientProvider client={client}>
							<WorkbenchNavigationProvider value={{ navigate, openTab }}>
								<WorkspaceNavigation mode="all" onChosen={chosen} />
							</WorkbenchNavigationProvider>
						</RuntimeManagementClientProvider>
					</QueryClientProvider>
				</MantineProvider>,
			),
		)

		const restartEast = container.querySelector<HTMLButtonElement>(
			'button[aria-label="重启插件 · Accounts East config"]',
		)!
		const startWest = container.querySelector<HTMLButtonElement>(
			'button[aria-label="启动插件 · Accounts West config"]',
		)!
		const logsWest = container.querySelector<HTMLButtonElement>(
			'button[aria-label="查看日志 · Accounts West config"]',
		)!
		expect(restartEast).not.toBeNull()
		expect(startWest).not.toBeNull()
		expect(logsWest).not.toBeNull()
		expect(
			container.querySelector('button[aria-label="启动插件 · Accounts East config"]'),
		).toBeNull()
		expect(
			container.querySelector('button[aria-label="重启插件 · Accounts West config"]'),
		).toBeNull()

		await click(restartEast)
		expect(applyLifecycleCommands).toHaveBeenCalledWith([{ address: owner, command: 'restart' }])
		expect(navigate).not.toHaveBeenCalled()

		const west: PluginNodeAddress = { ...owner, variant: 'fork', forkId: 'west' }
		await click(startWest)
		expect(applyLifecycleCommands).toHaveBeenCalledWith([{ address: west, command: 'start' }])
		expect(navigate).not.toHaveBeenCalled()

		await click(logsWest)
		expect(openTab).toHaveBeenCalledWith({
			path: buildPluginLogsHref(west),
			title: expect.stringContaining('Accounts West config'),
		})
		expect(chosen).toHaveBeenCalledOnce()
		expect(navigate).not.toHaveBeenCalled()
	})

	it('scopes the slash search hotkey to workspace-navigation when another hotkey scope holds focus', async () => {
		const { container } = await renderNavigation('publications')
		const navRoot = container.querySelector<HTMLElement>(
			'[data-plx-hotkey-scope="workspace-navigation"]',
		)!
		expect(navRoot).not.toBeNull()
		vi.spyOn(navRoot, 'getClientRects').mockReturnValue([
			{ x: 0, y: 0, width: 200, height: 400 },
		] as unknown as DOMRectList)
		const searchInput = navRoot.querySelector<HTMLInputElement>('input[type="search"]')!

		const otherScope = document.body.appendChild(document.createElement('div'))
		otherScope.setAttribute('data-plx-hotkey-scope', 'logs-page')
		const otherButton = otherScope.appendChild(document.createElement('button'))
		otherButton.focus()

		await act(async () => {
			otherButton.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }))
		})
		expect(document.activeElement).toBe(otherButton)

		const navButton = button('报表')
		await act(async () => {
			navButton.focus()
			navButton.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }))
		})
		expect(document.activeElement).toBe(searchInput)
	})
})

describe('user sidebar shortcuts in the native workspace snapshot', () => {
	const marketNode: PluginNodeAddress = {
		definition: {
			entry: { kind: 'package-root', packageName: '@example/market' },
			exportName: 'MarketPlugin',
		},
		variant: 'default',
	}
	const east: PluginNodeAddress = {
		definition: {
			entry: { kind: 'package-root', packageName: '@example/accounts' },
			exportName: 'AccountsPlugin',
		},
		variant: 'fork',
		forkId: 'east',
	}
	const west: PluginNodeAddress = { ...east, forkId: 'west' }
	const market: WorkbenchEntryLink = { target: marketNode, entryKey: 'market' }
	const eastAccount: WorkbenchEntryLink = {
		target: east,
		entryKey: 'account',
		location: '/accounts/alice',
	}
	const westAccount: WorkbenchEntryLink = { ...eastAccount, target: west }

	function publication(
		target: PluginNodeAddress,
		key: string,
		placement: WorkbenchLayoutEntry['placement'],
	): WorkbenchContentLayoutEntry {
		const descriptor = { kind: 'content' as const, owner: target.definition, key }
		return {
			descriptor,
			target: { node: target, displayName: target.definition.exportName },
			definitionRevisions: { target: 1 },
			placement,
			contentRef: { profile: 1, digest: 'a'.repeat(64), descriptor },
		}
	}

	function layout(entries: readonly WorkbenchLayoutEntry[]): WorkbenchLayout {
		return { profile: 1, revision: 1, target: null, entries }
	}

	function resolve(shortcut: WorkbenchEntryLink, entries: readonly WorkbenchLayoutEntry[]) {
		return resolveWorkbenchEntryLink(shortcut, compileWorkbenchSnapshot(null, layout(entries)))
	}

	beforeEach(() => {
		prepareNativeWorkbenchDom()
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		window.localStorage.clear()
		source.overview = null
		source.snapshot = compileWorkbenchSnapshot(null, layout([]))
	})

	async function mountShortcuts(initialShortcuts: readonly WorkbenchEntryLink[] = [market]) {
		const session = new WorkspaceSession({ basepath: '/', initialShortcuts })
		sessions.add(session)
		const { root } = await renderWorkspace(
			session,
			<>
				<WorkspacePersistence />
				<Workbench instance={session.workbench} />
			</>,
		)
		roots.add(root)
		await act(async () => {
			const started = await session.start('/logs', false)
			expect(started.status).toBe('applied')
		})
		return {
			session,
			async close() {
				await act(async () => {
					root.unmount()
					roots.delete(root)
					await session.dispose()
					sessions.delete(session)
				})
			},
		}
	}

	async function flushPreferences() {
		await act(async () => vi.advanceTimersByTime(180))
	}

	it('restores user additions, removals and order instead of merging changed Host defaults', async () => {
		const first = await mountShortcuts()
		await act(async () => {
			await first.session.setSidebarShortcut(eastAccount, true)
			await first.session.setSidebarShortcut(westAccount, true)
			await first.session.setSidebarShortcut(market, false)
			await first.session.moveSidebarShortcut(
				sidebarShortcutId(westAccount),
				sidebarShortcutId(eastAccount),
			)
		})
		await flushPreferences()
		await first.close()
		const { session } = await mountShortcuts([market, eastAccount, westAccount])
		expect(session.sidebarShortcuts()).toEqual([westAccount, eastAccount])
		expect(session.isSidebarShortcut(market)).toBe(false)
	})

	it('keeps an explicitly empty sidebar empty after saving and reopening', async () => {
		const first = await mountShortcuts()
		await act(async () => first.session.setSidebarShortcut(market, false))
		expect(first.session.sidebarShortcuts()).toEqual([])
		await flushPreferences()
		await first.close()
		const { session } = await mountShortcuts()
		expect(session.sidebarShortcuts()).toEqual([])
		expect(session.isSidebarShortcut(market)).toBe(false)
	})

	it('initializes a missing preference without discarding the saved native navigation mode', async () => {
		const first = await mountShortcuts([])
		await act(async () => first.session.setNavigationMode('labels'))
		const snapshot = first.session.workbench.createSnapshot()
		await first.close()
		const border = snapshot.layout.borders!.find((candidate) => candidate.location === 'left')!
		delete border.config.shortcuts
		window.localStorage.setItem(workspaceStorageKey('/'), JSON.stringify(snapshot))
		const { session } = await mountShortcuts()
		expect(session.sidebarShortcuts()).toEqual([market])
		expect(session.navigationMode()).toBe('labels')
	})

	it.each(['invalid target', 'duplicate identity'] as const)(
		'rejects %s in persisted preferences and preserves the original recovery data',
		async (corruption) => {
			const first = await mountShortcuts()
			const snapshot = first.session.workbench.createSnapshot()
			await first.close()
			const border = snapshot.layout.borders!.find((candidate) => candidate.location === 'left')!
			border.config.shortcuts =
				corruption === 'invalid target'
					? [{ target: { variant: 'default' }, entryKey: 'market' }]
					: [market, structuredClone(market)]
			const raw = JSON.stringify(snapshot)
			const key = workspaceStorageKey('/')
			window.localStorage.setItem(key, raw)
			const storage = new WorkspaceSnapshotStorage(key)
			expect(
				() => new WorkspaceSession({ basepath: '/', storage, initialShortcuts: [market] }),
			).toThrow(WorkspaceRestoreError)
			expect(storage.blocked).toBe(true)
			storage.schedule()
			storage.retry()
			await flushPreferences()
			expect(window.localStorage.getItem(key)).toBe(raw)
		},
	)

	it('keeps the pinned column, activity rail and catalog in sync through the leading pin controls', async () => {
		const { session } = await mountShortcuts([])
		source.snapshot = compileWorkbenchSnapshot(
			null,
			layout([
				publication(marketNode, 'market', {
					kind: 'route',
					path: '/market',
					title: 'Marketplace',
					navigation: { label: 'Marketplace' },
					frame: 'shell',
					order: 0,
				}),
			]),
		)
		const { root, container } = await renderWorkspace(
			session,
			<>
				<ActivityRail onShowPlugins={() => undefined} />
				<PinnedApplications />
				<WorkspaceNavigation mode="publications" />
			</>,
		)
		roots.add(root)
		const rail = container.querySelector('nav[aria-label="工作区入口"]')!
		const pinned = container.querySelector('section[aria-label="已固定到侧栏"]')!
		const apps = rail.querySelector('a[aria-label="应用"]')
		expect(apps?.getAttribute('href')).toBe('/apps')
		expect(rail.querySelector('[role="separator"]')?.nextElementSibling).toBe(apps)
		expect(rail.querySelector('[aria-label="Marketplace"]')).toBeNull()
		expect(pinned.querySelector('[role="listitem"]')).toBeNull()
		const pin = container.querySelector<HTMLButtonElement>(
			'button[aria-label="固定到侧栏 Marketplace"]',
		)!
		expect(pin).not.toBeNull()
		expect(pin.previousElementSibling?.getAttribute('aria-label')).toBe('Marketplace')
		const newTab = pin.nextElementSibling!
		expect(newTab.getAttribute('aria-label')).toBe('在新标签页打开 Marketplace')
		expect(newTab.nextElementSibling?.getAttribute('aria-label')).toBe('打开插件配置 MarketPlugin')
		await act(async () => pin.click())
		expect(session.sidebarShortcuts()).toEqual([market])
		expect(apps?.nextElementSibling?.getAttribute('aria-label')).toBe('Marketplace')
		expect(apps?.nextElementSibling?.getAttribute('href')).toBe('/market')
		expect(
			container.querySelector('button[aria-label="取消侧栏固定 Marketplace"][aria-pressed="true"]'),
		).not.toBeNull()
		expect(rail.querySelector('button[aria-label="取消侧栏固定 Marketplace"]')).toBeNull()
		const remove = pinned.querySelector<HTMLButtonElement>(
			'button[aria-label="取消侧栏固定 Marketplace"]',
		)!
		expect(remove.previousElementSibling?.getAttribute('aria-label')).toBe('Marketplace')
		expect(remove.previousElementSibling?.previousElementSibling?.getAttribute('aria-label')).toBe(
			'排序 Marketplace',
		)
		expect(container.querySelector('[role="dialog"]')).toBeNull()
		await act(async () => remove.click())
		expect(session.sidebarShortcuts()).toEqual([])
		expect(rail.querySelector('[aria-label="Marketplace"]')).toBeNull()
		expect(pinned.querySelector('[role="listitem"]')).toBeNull()
		expect(
			container.querySelector('button[aria-label="固定到侧栏 Marketplace"][aria-pressed="false"]'),
		).not.toBeNull()
	})

	it('keeps a withdrawn shortcut unavailable without substituting another fork or rewriting its identity', () => {
		const shortcut = structuredClone(eastAccount)
		const saved = JSON.stringify(shortcut)
		const active = publication(east, 'account', {
			kind: 'route',
			path: '/accounts/:id',
			title: 'Account',
			frame: 'shell',
			order: 0,
		})
		expect(resolve(shortcut, [active]).href).toBe('/accounts/alice')
		const replacement = publication(west, 'account', active.placement)
		const unavailable = resolve(shortcut, [replacement])
		expect(unavailable.href).toBeUndefined()
		expect(unavailable.unavailable).toBeTruthy()
		expect(JSON.stringify(shortcut)).toBe(saved)
	})

	it('opens a concrete parameter route and preserves the saved query and fragment', () => {
		const entry = publication(east, 'account', {
			kind: 'route',
			path: '/accounts/:id',
			title: 'Account',
			frame: 'shell',
			order: 0,
		})
		expect(
			resolve({ ...eastAccount, location: '/accounts/alice?view=events#latest' }, [entry]),
		).toEqual({
			label: 'Account',
			ownerName: 'AccountsPlugin',
			kind: 'route',
			href: '/accounts/alice?view=events#latest',
		})
	})

	it.each([undefined, '/accounts/:id', '/different/alice'])(
		'keeps an unbound or mismatched parameter route unavailable: %s',
		(location) => {
			const entry = publication(east, 'account', {
				kind: 'route',
				path: '/accounts/:id',
				title: 'Account',
				frame: 'shell',
				order: 0,
			})
			const result = resolve(
				{ target: east, entryKey: 'account', ...(location ? { location } : {}) },
				[entry],
			)
			expect(result.href).toBeUndefined()
			expect(result.unavailable).toBeTruthy()
		},
	)

	it('uses the canonical owner URL when a route conflicts and returns to the short URL after the conflict withdraws', () => {
		const entry = publication(east, 'account', {
			kind: 'route',
			path: '/accounts/:id',
			title: 'Account',
			frame: 'shell',
			order: 0,
		})
		const conflict = publication(west, 'account', entry.placement)
		expect(resolve(eastAccount, [conflict, entry]).href).toBe(
			buildWorkbenchHref(east, '/accounts/alice'),
		)
		expect(resolve(eastAccount, [entry]).href).toBe('/accounts/alice')
	})

	it('resolves a tab against its fork and rejects a saved route location if that key is now a tab', () => {
		const tab = publication(east, 'account', { kind: 'tab', label: 'Account', order: 0 })
		expect(resolve({ target: east, entryKey: 'account' }, [tab]).href).toBe(
			buildPluginDetailHref(east) + '?entry=account',
		)
		expect(resolve(eastAccount, [tab])).toMatchObject({ unavailable: '标签页不接受页面路径' })
		expect(resolve({ target: west, entryKey: 'account' }, [tab]).href).toBeUndefined()
		const panel = publication(east, 'account', {
			kind: 'panel',
			region: 'right',
			label: 'Account',
			order: 0,
		})
		expect(resolve({ target: east, entryKey: 'account' }, [panel]).href).toBeUndefined()
	})

	it('refuses an entry link shadowed by a more specific route on the same owner', () => {
		const parameter = publication(east, 'account', {
			kind: 'route',
			path: '/accounts/:id',
			title: 'Account',
			frame: 'shell',
			order: 0,
		})
		const exact = publication(east, 'admin', {
			kind: 'route',
			path: '/accounts/admin',
			title: 'Admin',
			frame: 'shell',
			order: 0,
		})
		const snapshot = compileWorkbenchSnapshot(null, layout([parameter, exact]))
		for (const address of ['preferred', 'canonical'] as const) {
			expect(
				resolveWorkbenchEntryLink(
					{ ...eastAccount, location: '/accounts/admin' },
					snapshot,
					address,
				).href,
			).toBeUndefined()
		}
		expect(resolveWorkbenchEntryLink(eastAccount, snapshot, 'canonical').href).toBe(
			buildWorkbenchHref(east, '/accounts/alice'),
		)
		expect(resolve({ ...eastAccount, location: '/accounts/%3Aid' }, [parameter]).href).toBe(
			'/accounts/%3Aid',
		)
	})
})
