// @vitest-environment jsdom

import { ModalsProvider } from '@mantine/modals'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Actions, BorderNode, DockLocation, TabNode } from 'flexlayout-react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppThemeProvider } from '../../src/app/AppThemeProvider'
import { AppLocaleProvider } from '../../src/app/frames/AppLocaleProvider'
import { NotificationCenterProvider } from '../../src/app/notifications/NotificationCenterProvider'
import { notifyAndRecord } from '../../src/app/notifications/notifyBridge'
import { WorkbenchNavigationProvider } from '../../src/app/workbench/context'
import { WorkspaceSessionProvider } from '../../src/app/workbench/workspaceContext'
import { WorkspaceSession } from '../../src/app/workbench/session'
import { WorkbenchShell } from '../../src/app/workbench/WorkbenchShell'
import { ACCENT_STORAGE_KEY } from '../../src/theme/accent/accentPresets'
import { openDocument, prepareNativeWorkbenchDom } from '../fixtures/native-workbench'
import { controlNode } from '../fixtures/plugin-controls'

vi.mock('../../src/app/log_viewer/LogPreview', () => ({ LogPreview: () => null }))
vi.mock('../../src/workbench/runtime', () => ({
	useWorkbenchTargetSnapshot: () => ({ layout: { entries: [], revision: 1 } }),
	useWorkbenchRuntime: () => ({ runningPluginsReady: false, runningPluginKeys: new Set() }),
}))

vi.mock('../../src/app/product', () => ({
	useProduct: () => ({ displayName: 'Fixture Workbench' }),
	useOptionalRuntimeMeta: () => null,
}))
vi.mock('../../src/app/workbench/shell/WorkbenchUpdateStatus', () => ({
	WorkbenchUpdateStatus: () => <span>运行更新</span>,
}))
vi.mock('../../src/app/home/HomeIntro', () => ({
	HomeIntro: () => <input aria-label="文档输入" defaultValue="draft" />,
}))
vi.mock('../../src/app/log_viewer/LogsPage', () => ({
	LogsPage: () => <input aria-label="日志输入" defaultValue="draft" />,
}))
vi.mock('../../src/app/plugins/catalog/PluginCatalog', () => ({
	PluginCatalog: () => <input aria-label="插件输入" defaultValue="draft" />,
}))
vi.mock('../../src/app/workbench/PluginTools', () => ({
	PluginTool: () => <div data-testid="plugin-tool">插件工具</div>,
}))
vi.mock('../../src/app/security/SecurityScreen', () => ({
	SecurityScreen: () => <input aria-label="安全输入" defaultValue="draft" />,
}))
vi.mock('../../src/app/workbench/WorkspaceNavigation', () => ({
	WorkspaceNavigation: ({ autofocus = false }: { autofocus?: boolean }) => (
		<input autoFocus={autofocus} data-autofocus={autofocus || undefined} aria-label="入口搜索" />
	),
}))

const roots: Root[] = []
const openTab = vi.fn()
const sessions: WorkspaceSession[] = []
beforeEach(prepareNativeWorkbenchDom)
afterEach(async () => {
	await act(async () => {
		for (const root of roots.splice(0)) root.unmount()
		for (const session of sessions.splice(0)) await session.dispose()
	})
	document.body.replaceChildren()
	window.localStorage.clear()
	vi.useRealTimers()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})
async function workspace() {
	const session = new WorkspaceSession()
	const navigate = vi.fn()
	sessions.push(session)
	const container = document.body.appendChild(document.createElement('div'))
	const root = createRoot(container)
	roots.push(root)
	await act(async () =>
		root.render(
			<AppThemeProvider>
				<AppLocaleProvider>
					<ModalsProvider>
						<NotificationCenterProvider>
							<WorkspaceSessionProvider value={session}>
								<WorkbenchNavigationProvider value={{ navigate, openTab }}>
									<WorkbenchShell />
								</WorkbenchNavigationProvider>
							</WorkspaceSessionProvider>
						</NotificationCenterProvider>
					</ModalsProvider>
				</AppLocaleProvider>
			</AppThemeProvider>,
		),
	)
	return { session, container, navigate }
}
function tab(container: HTMLElement, id: string) {
	const element = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((candidate) =>
		candidate.getAttribute('aria-controls')?.endsWith(id),
	)
	if (!element) throw new Error(`Native tab ${id} is missing`)
	return element
}
async function click(element: HTMLElement) {
	await act(async () => element.click())
}
async function appear(selector: string) {
	await act(async () => {
		await vi.waitUntil(() => document.querySelector(selector))
	})
}
async function pressKey(element: HTMLElement, key: string, options: KeyboardEventInit = {}) {
	const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
	await act(async () => {
		element.dispatchEvent(event)
		element.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, ...options }))
	})
	return event
}

describe('native Shell interaction contracts', () => {
	it('duplicates the active document with the plus button and leaves search separate', async () => {
		const { session, container } = await workspace()
		const first = await openDocument(session, '/logs')
		const second = await openDocument(session, '/security')
		await act(async () => {
			await session.workbench.dispatch(
				Actions.moveNode(
					second,
					session.workbench.getDocument(first)!.containerId!,
					DockLocation.RIGHT,
					-1,
				),
			)
			session.workbench.activate(first)
		})
		expect(container.querySelectorAll('[aria-label="复制当前标签页"]')).toHaveLength(1)
		expect(tab(container, first).querySelector('[aria-label="复制当前标签页"]')).not.toBeNull()
		expect(tab(container, second).querySelector('[aria-label="复制当前标签页"]')).toBeNull()
		await click(container.querySelector('[aria-label="复制当前标签页"]')!)
		expect(openTab).toHaveBeenCalledWith({
			path: session.workbench.getDocument(first)!.href,
			title: session.workbench.getDocument(first)!.title,
			afterDocumentId: first,
		})
		expect(document.querySelector('[role="dialog"]')).toBeNull()
		await click(container.querySelector('[aria-label="打开命令面板"]')!)
		await appear('[aria-label="入口搜索"]')
		expect(document.querySelector('[aria-label="入口搜索"]')).not.toBeNull()
	})

	it('persists the sidebar display mode without disturbing the active document', async () => {
		const { session, container } = await workspace()
		const id = await openDocument(session, '/plugins')
		expect((session.workbench.model.getNodeById('border_left') as BorderNode).getSelected()).toBe(
			-1,
		)
		await act(async () => session.showTool())
		const input = container.querySelector<HTMLInputElement>('[aria-label="插件输入"]')!
		input.value = 'independent draft'
		const rail = container.querySelector('[aria-label="工作区入口"]')!
		expect(rail.getAttribute('data-mode')).toBe('icons')
		await click(container.querySelector('[aria-label="显示图标与文字"]')!)
		expect(rail.getAttribute('data-mode')).toBe('labels')
		await act(async () => {
			session.workbench.activate('navigation')
		})
		const restored = new WorkspaceSession({ snapshot: session.workbench.createSnapshot() })
		sessions.push(restored)
		expect(restored.navigationMode()).toBe('labels')
		expect(session.workbench.getActiveDocument()?.id).toBe(id)
		await click(container.querySelector('[aria-label="仅显示图标"]')!)
		expect(rail.getAttribute('data-mode')).toBe('icons')
		expect(input.value).toBe('independent draft')
		expect(session.workbench.getDocument(id)).not.toBeNull()
	})

	it('preserves the fixed navigation tool and isolates document keyboard commands from text inputs', async () => {
		const { session, container, navigate } = await workspace()
		const plugins = await openDocument(session, '/plugins')
		await act(async () => {
			const result = await session.workbench.dispatch(Actions.deleteTab('navigation'))
			expect(result.status).toBe('denied')
		})
		expect(session.workbench.model.getNodeById('navigation')).toBeInstanceOf(TabNode)
		const pluginsButton = container.querySelector<HTMLElement>(
			'.plx-activity [aria-label="插件管理"]',
		)!
		const leftBorder = () => session.workbench.model.getNodeById('border_left') as BorderNode
		// Initial /plugins entry keeps border_left collapsed for full-width operations table.
		expect(leftBorder().getSelected()).toBe(-1)
		expect(session.isToolVisible('navigation')).toBe(false)
		// Clicking Plugins while already in /plugins opens border_left (selected === 0).
		await click(pluginsButton)
		expect(leftBorder().getSelected()).toBe(0)
		expect(session.isToolVisible('navigation')).toBe(true)
		// Clicking Plugins once more collapses border_left.
		await click(pluginsButton)
		expect(leftBorder().getSelected()).toBe(-1)
		expect(session.isToolVisible('navigation')).toBe(false)
		expect(session.workbench.model.getNodeById('navigation')).toBeInstanceOf(TabNode)
		const logs = await openDocument(session, '/logs')
		// From a non-plugin page, clicking Plugins navigates to /plugins without expanding border_left.
		await click(pluginsButton)
		expect(navigate).toHaveBeenCalledWith('/plugins')
		expect(leftBorder().getSelected()).toBe(-1)
		expect(session.isToolVisible('navigation')).toBe(false)
		const input = container.querySelector<HTMLInputElement>('[aria-label="日志输入"]')!
		await act(async () => input.focus())
		const edit = await pressKey(input, 'w', { ctrlKey: true, code: 'KeyW' })
		expect(edit.defaultPrevented).toBe(false)
		expect(session.workbench.getDocument(logs)).not.toBeNull()
		const target = tab(container, logs)
		await act(async () => target.focus())
		const close = await pressKey(target, 'w', { ctrlKey: true, code: 'KeyW' })
		expect(close.defaultPrevented).toBe(true)
		expect(session.workbench.getDocument(logs)).toBeNull()
		const nativeScope = container.querySelector<HTMLElement>('.worksplit-workbench')!
		await act(async () => {
			await vi.waitUntil(() => document.activeElement === nativeScope)
		})
		const nextClose = await pressKey(nativeScope, 'w', { ctrlKey: true, code: 'KeyW' })
		expect(nextClose.defaultPrevented).toBe(true)
		expect(session.workbench.getDocument(plugins)).toBeNull()
	})

	it('keeps scoped keyboard commands available when maximizing hides a focused sibling container', async () => {
		const { session, container } = await workspace()
		const logs = await openDocument(session, '/logs')
		const security = await openDocument(session, '/security')
		const input = container.querySelector<HTMLInputElement>('[aria-label="安全输入"]')!
		input.value = 'retained across maximize'
		const group = session.workbench.getContext().activeContainerId!
		// A browser's visibility blur runs before the next animation-frame focus handoff.
		vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
		await act(async () => {
			await session.workbench.dispatch(Actions.moveNode(security, group, DockLocation.RIGHT, -1))
			session.workbench.activate(logs)
		})
		const focusedSibling = tab(container, security)
		await act(async () => focusedSibling.focus())
		await pressKey(focusedSibling, 'M', {
			code: 'KeyM',
			ctrlKey: true,
			shiftKey: true,
		})
		expect(session.workbench.model.getMaximizedTabset()).toBeDefined()
		const hiddenContainer = focusedSibling.closest<HTMLElement>('.flexlayout__tabset_container')!
		expect(hiddenContainer.style.display).toBe('none')
		// Chromium blurs hidden focus to body; JSDOM also needs it temporarily visible to blur.
		hiddenContainer.style.display = ''
		focusedSibling.blur()
		hiddenContainer.style.display = 'none'
		const nativeScope = container.querySelector<HTMLElement>('.worksplit-workbench')!
		await act(async () => {
			await vi.advanceTimersToNextFrame()
		})
		expect(document.activeElement).toBe(nativeScope)
		vi.useRealTimers()
		const restore = await pressKey(nativeScope, 'M', {
			code: 'KeyM',
			ctrlKey: true,
			shiftKey: true,
		})
		expect(restore.defaultPrevented).toBe(true)
		expect(session.workbench.model.getMaximizedTabset()).toBeUndefined()
		expect(container.querySelector('[aria-label="安全输入"]')).toBe(input)
		expect(input.value).toBe('retained across maximize')
	})

	it('opens entry search from an editor, cycles documents by physical bracket keys, and redraws dirty state without remounting content', async () => {
		const { session, container } = await workspace()
		const logs = await openDocument(session, '/logs')
		const input = container.querySelector<HTMLInputElement>('[aria-label="日志输入"]')!
		input.value = 'keep this draft'
		await openDocument(session, '/security')
		const shell = container.querySelector<HTMLElement>('.plx-workspace')!
		await act(async () => shell.focus())
		await pressKey(shell, '{', { code: 'BracketLeft', ctrlKey: true, shiftKey: true })
		expect(session.workbench.getActiveDocument()?.id).toBe(logs)
		expect(container.querySelector('[aria-label="日志输入"]')).toBe(input)
		await act(async () => {
			session.documents.get(logs)!.editor = {
				getState: () => ({ hasUnsavedChanges: true, token: 1 }),
				isWritePending: () => false,
			}
			session.notifyContentState()
		})
		expect(tab(container, logs).querySelector('[aria-label="未保存的更改"]')).not.toBeNull()
		expect(input.value).toBe('keep this draft')
		await act(async () => input.focus())
		// Mod+K is the command palette shortcut; Mod+P stays bound to the same dialog.
		const search = await pressKey(input, 'k', { ctrlKey: true, code: 'KeyK' })
		expect(search.defaultPrevented).toBe(true)
		await appear('[role="dialog"]')
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain('命令面板')
		expect(document.activeElement?.getAttribute('aria-label')).toBe('入口搜索')
	})

	it('changes light/dark/system and accent settings through the retained Mantine Provider while native documents keep their DOM', async () => {
		const { session, container } = await workspace()
		const logs = await openDocument(session, '/logs')
		const input = container.querySelector<HTMLInputElement>('[aria-label="日志输入"]')!
		input.value = 'theme should retain me'
		await click(container.querySelector('[aria-label="外观"]')!)
		await appear('.mantine-Popover-dropdown')
		const scheme = document.querySelector<HTMLInputElement>('input[value="dark"]')!
		await click(scheme)
		expect(document.documentElement.getAttribute('data-mantine-color-scheme')).toBe('dark')
		expect(window.localStorage.getItem('pluxel-color-scheme')).toBe('dark')
		await click(document.querySelector<HTMLInputElement>('input[value="auto"]')!)
		expect(window.localStorage.getItem('pluxel-color-scheme')).toBe('auto')
		await click(document.querySelector('[aria-label="主题色：靛蓝"]')!)
		expect(JSON.parse(window.localStorage.getItem(ACCENT_STORAGE_KEY)!)).toBe('indigo')
		expect(session.workbench.getDocument(logs)).not.toBeNull()
		expect(container.querySelector('[aria-label="日志输入"]')).toBe(input)
		expect(input.value).toBe('theme should retain me')
	})

	it('keeps notification history reachable from the compact toolbar', async () => {
		const { container } = await workspace()
		await act(async () =>
			notifyAndRecord({ title: '保存结果', message: '配置已保存', color: 'green' }),
		)
		const trigger = container.querySelector<HTMLButtonElement>('[aria-label="通知，1 条未读"]')!
		expect(trigger.querySelector('.plx-workspace__notifications-badge')?.textContent).toBe('1')
		await click(trigger)
		await appear('.mantine-Popover-dropdown')
		expect(document.querySelector('.mantine-Popover-dropdown')?.textContent).toContain('配置已保存')
		expect(trigger.getAttribute('aria-label')).toBe('通知，0 条未读')
		expect(trigger.querySelector('.plx-workspace__notifications-badge')).toBeNull()
		const clear = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
			(element) => element.textContent === '清空历史',
		)!
		await click(clear)
		expect(document.querySelector('.mantine-Popover-dropdown')?.textContent).toContain('暂无通知')
	})

	it('renders clickable notification action buttons that navigate and close the popover', async () => {
		const { container, navigate } = await workspace()
		await act(async () => {
			notifyAndRecord({
				title: '日志告警',
				message: '发现新错误',
				color: 'yellow',
				action: { label: '查看日志', href: '/logs?level=problems' },
			})
			notifyAndRecord({
				title: '插件异常',
				message: '示例插件启动失败',
				color: 'red',
				action: { label: '查看插件', href: '/plugins/demo' },
			})
		})
		const trigger = container.querySelector<HTMLButtonElement>('[aria-label="通知，2 条未读"]')!
		await click(trigger)
		await appear('.mantine-Popover-dropdown')
		const dropdown = document.querySelector('.mantine-Popover-dropdown')!
		expect(dropdown.textContent).toContain('查看日志')
		const actionButton = [...dropdown.querySelectorAll<HTMLButtonElement>('button')].find(
			(button) => button.textContent === '查看插件',
		)!
		expect(actionButton).toBeDefined()
		expect(trigger.getAttribute('aria-expanded')).toBe('true')
		await click(actionButton)
		expect(navigate).toHaveBeenCalledWith('/plugins/demo')
		expect(trigger.getAttribute('aria-expanded')).toBe('false')
	})

	it('displays unified contextual shortcut sections in the keyboard help modal', async () => {
		const { container } = await workspace()
		await click(container.querySelector<HTMLButtonElement>('.plx-workspace__workspace-menu')!)
		await appear('.mantine-Menu-dropdown')
		const helpItem = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
			(item) => item.textContent?.includes('键盘操作'),
		)!
		await click(helpItem)
		await appear('[role="dialog"]')
		const dialogText = document.querySelector('[role="dialog"]')?.textContent ?? ''
		expect(dialogText).toContain('工作区')
		expect(dialogText).toContain('插件目录')
		expect(dialogText).toContain('插件配置与详情')
		expect(dialogText).toContain('日志阅读器')
		expect(dialogText).toContain('聚焦日志过滤')
	})

	it('makes left and right borders mutually exclusive on narrow viewports (<= 900px)', async () => {
		const originalInnerWidth = window.innerWidth
		Object.defineProperty(window, 'innerWidth', { value: 760, configurable: true })
		try {
			const { session, container } = await workspace()
			const id = await openDocument(session, '/plugins')
			await act(async () => {
				session.documents.get(id)!.plugin = controlNode('DemoPlugin')
				session.notifyContentState()
			})
			const leftBorder = () =>
				session.workbench.model.getNodeById('border_left') as BorderNode | undefined
			const rightBorder = () =>
				session.workbench.model.getNodeById('border_right') as BorderNode | undefined
			await act(async () => {
				await vi.waitUntil(() => session.panelAvailable('right'))
			})
			const leftToggle = container.querySelector<HTMLButtonElement>('[aria-label="左侧导航"]')!
			const rightToggle = container.querySelector<HTMLButtonElement>('[aria-label="右侧面板"]')!
			expect(rightToggle.disabled).toBe(false)

			// Ensure left is open and right is closed initially.
			if ((leftBorder()?.getSelected() ?? -1) < 0) {
				await click(leftToggle)
			}
			expect(leftBorder()!.getSelected()).toBeGreaterThanOrEqual(0)
			expect(rightBorder()!.getSelected()).toBe(-1)

			// Opening right border on narrow viewport auto-collapses left border.
			await click(rightToggle)
			await act(async () => {
				await vi.waitUntil(() => (rightBorder()?.getSelected() ?? -1) >= 0)
			})
			expect(rightBorder()!.getSelected()).toBeGreaterThanOrEqual(0)
			expect(leftBorder()!.getSelected()).toBe(-1)

			// Opening left border on narrow viewport auto-collapses right border.
			await click(leftToggle)
			await act(async () => {
				await vi.waitUntil(() => (leftBorder()?.getSelected() ?? -1) >= 0)
			})
			expect(leftBorder()!.getSelected()).toBeGreaterThanOrEqual(0)
			expect(rightBorder()!.getSelected()).toBe(-1)

			// On wide viewports (> 900px), both borders may stay open simultaneously.
			Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true })
			await click(rightToggle)
			await act(async () => {
				await vi.waitUntil(() => (rightBorder()?.getSelected() ?? -1) >= 0)
			})
			expect(rightBorder()!.getSelected()).toBeGreaterThanOrEqual(0)
			expect(leftBorder()!.getSelected()).toBeGreaterThanOrEqual(0)
		} finally {
			Object.defineProperty(window, 'innerWidth', {
				value: originalInnerWidth,
				configurable: true,
			})
		}
	})

	it('toggles border_bottom via Mod+J even when document.body has focus', async () => {
		const { session } = await workspace()
		await openDocument(session, '/logs')
		const bottomBorder = () =>
			session.workbench.model.getNodeById('border_bottom') as BorderNode | undefined
		expect(bottomBorder()?.isShowing()).toBe(true)
		expect(bottomBorder()?.getSelected()).toBe(-1)

		// Blur active element so focus falls back to document.body.
		await act(async () => {
			if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
		})
		expect(document.activeElement).toBe(document.body)

		const openEvent = await pressKey(document.body, 'j', { ctrlKey: true, code: 'KeyJ' })
		expect(openEvent.defaultPrevented).toBe(true)
		await act(async () => {
			await vi.waitUntil(() => (bottomBorder()?.getSelected() ?? -1) >= 0)
		})
		expect(bottomBorder()?.isShowing()).toBe(true)
		expect(bottomBorder()?.getSelectedNode()?.getId()).toBe('console-logs')

		const closeEvent = await pressKey(document.body, 'j', { ctrlKey: true, code: 'KeyJ' })
		expect(closeEvent.defaultPrevented).toBe(true)
		await act(async () => {
			await vi.waitUntil(() => bottomBorder()?.getSelected() === -1)
		})
		expect(bottomBorder()?.isShowing()).toBe(true)
	})

	it('shows unavailable reason tooltips when left or right layout controls are disabled', async () => {
		const { session, container } = await workspace()
		await openDocument(session, '/logs')
		const leftToggle = container.querySelector<HTMLButtonElement>('[aria-label="左侧导航"]')!
		const rightToggle = container.querySelector<HTMLButtonElement>('[aria-label="右侧面板"]')!
		expect(leftToggle.disabled).toBe(true)
		expect(rightToggle.disabled).toBe(true)

		const leftWrapper = leftToggle.parentElement!
		await act(async () => {
			leftWrapper.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
			leftWrapper.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }))
		})
		await appear('[role="tooltip"]')
		expect(document.body.textContent).toContain('左侧插件目录仅在插件工作区可用')

		await act(async () => {
			leftWrapper.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
			leftWrapper.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }))
		})

		const rightWrapper = rightToggle.parentElement!
		await act(async () => {
			rightWrapper.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
			rightWrapper.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }))
		})
		await act(async () => {
			await vi.waitUntil(() =>
				document.body.textContent?.includes('右侧面板仅在打开插件页面时可用'),
			)
		})
		expect(document.body.textContent).toContain('右侧面板仅在打开插件页面时可用')
	})
})
