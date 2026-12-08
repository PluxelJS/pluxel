// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { formatPluginNodeRoute, type PluginNodeAddress } from '@pluxel/core'
import type { PluginCatalogSection } from '@pluxel/services/management/client'
import type { WorkbenchLayoutEntry } from '@pluxel/workbench/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchNavigationProvider } from '../../src/app/workbench/context'
import {
	WorkspaceNavigation,
	type WorkspaceCommand,
} from '../../src/app/workbench/WorkspaceNavigation'
import {
	compileWorkbenchSnapshot,
	type WorkbenchTargetSnapshot,
} from '../../src/workbench/client-snapshot'
import { buildPluginDetailHref, buildPluginLogsHref } from '../../src/workbench/paths'
import { RuntimeManagementClientProvider, type RuntimeManagementClient } from '../../src/runtime'
import { prepareNativeWorkbenchDom } from '../fixtures/native-workbench'

const source = vi.hoisted(() => ({
	snapshot: undefined as WorkbenchTargetSnapshot | undefined,
	sections: [] as readonly PluginCatalogSection[],
}))
vi.mock('../../src/workbench/runtime', () => ({
	useWorkbenchTargetSnapshot: () => source.snapshot,
}))
vi.mock('../../src/app/plugins/pluginOverview', () => ({
	usePluginOverview: () => ({
		overview: {
			sections: source.sections,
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
		},
	}),
}))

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
	entry('reserved', { kind: 'route', path: '/logs', title: '插件日志', frame: 'shell', order: 4 }),
]
const roots: Root[] = []
beforeEach(() => {
	prepareNativeWorkbenchDom()
	source.sections = []
	source.snapshot = compileWorkbenchSnapshot(null, {
		profile: 1,
		revision: 1,
		target: null,
		entries,
	})
})
afterEach(async () => {
	await act(async () => {
		for (const root of roots.splice(0)) root.unmount()
	})
	document.body.replaceChildren()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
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
	roots.push(root)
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
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value)
		element.dispatchEvent(new Event('input', { bubbles: true }))
	})
}

describe('workspace entry discovery', () => {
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
		expect(current.getAttribute('title')).toContain('Accounts East · 业务工具')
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
		source.sections = [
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
		]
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
		// Disabled commands are skipped; the focus stays on the last enabled entry.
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
		roots.push(root)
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
