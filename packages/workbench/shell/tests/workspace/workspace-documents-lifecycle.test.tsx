// @vitest-environment jsdom

import type { PluginNodeAddress } from '@pluxel/core'
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
	useRouter,
	useRouterState,
	type AnyRouter,
} from '@tanstack/react-router'
import { useContent, Workbench } from '@worksplit/react'
import { Actions, DockLocation, TabGroupNode, TabNode } from 'flexlayout-react'
import { Activity, act, useEffect, useMemo, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RouteErrorBoundary } from '../../src/app/router/RouteErrorBoundary'
import {
	useDocumentWorkspace,
	useOptionalWorkbenchDocument,
} from '../../src/app/workbench/document'
import { useNativeMenus } from '../../src/app/workbench/nativeMenus'
import { WorkspaceSession } from '../../src/app/workbench/session'
import {
	WorkspacePersistence,
	WorkspaceRestoreError,
	WorkspaceSnapshotStorage,
	workspaceStorageKey,
} from '../../src/app/workbench/snapshot'
import { buildPluginDetailHref } from '../../src/workbench/paths'
import {
	openDocument,
	prepareNativeWorkbenchDom,
	renderWorkspace,
} from '../fixtures/native-workbench'

type EditingModel = {
	dirty: boolean
	revision: number
	save?: () => Promise<void>
	dispose: ReturnType<typeof vi.fn<() => void>>
	router: AnyRouter
	setHidden?: (hidden: boolean) => void
}

const fixtures = vi.hoisted(() => ({
	pageKind: 'document' as 'document' | 'editor' | 'menus',
	captureModals: false,
	models: new Map<string, EditingModel>(),
	decisions: [] as { onConfirm?: () => void; onCancel?: () => void; title?: unknown }[],
	pluginLabel: 'FontsPlugin' as string | undefined,
	refreshPluginTitle: () => {},
}))

vi.mock('../../src/app/log_viewer/LogPreview', () => ({ LogPreview: () => null }))
vi.mock('../../src/app/home/HomeIntro', () => ({
	HomeIntro: () => <input aria-label="文档输入" defaultValue="draft" />,
}))
vi.mock('../../src/app/log_viewer/LogsPage', () => ({
	LogsPage: () => {
		if (fixtures.pageKind === 'document') return <DocumentPage />
		if (fixtures.pageKind === 'editor') return <Editor />
		return <input aria-label="日志输入" defaultValue="draft" />
	},
}))
vi.mock('../../src/app/security/SecurityScreen', () => ({
	SecurityScreen: () => {
		if (fixtures.pageKind === 'document') return <DocumentPage />
		if (fixtures.pageKind === 'editor') return <Editor />
		return <input aria-label="安全输入" defaultValue="draft" />
	},
}))
vi.mock('../../src/app/router/screens/RouteErrorScreen', () => ({
	RouteErrorScreen: () => <p role="alert">页面错误</p>,
}))
vi.mock('../../src/app/workbench/PluginNavigation', () => ({
	PluginNavigation: () => <input aria-label="Search plugins" />,
}))
vi.mock('../../src/app/workbench/WorkspaceNavigation', () => ({
	WorkspaceNavigation: () =>
		fixtures.pageKind === 'menus' ? <input aria-label="入口搜索" /> : null,
}))
vi.mock('../../src/app/plugins/detail/RightPane', () => ({ RightPane: () => null }))
vi.mock('../../src/app/plugins/config/usePluginConfig', () => ({ usePluginConfig: () => ({}) }))
vi.mock('../../src/app/plugins/detail/usePluginDetail', async () => {
	const { useState: useReactState } = await import('react')
	return {
		usePluginDetail: () => {
			const [, setRevision] = useReactState(0)
			fixtures.refreshPluginTitle = () => setRevision((value) => value + 1)
			return {
				detail: fixtures.pluginLabel ? { label: fixtures.pluginLabel } : undefined,
				ready: false,
			}
		},
	}
})
vi.mock('@mantine/modals', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@mantine/modals')>()
	return {
		...actual,
		openConfirmModal: (options: Parameters<typeof actual.openConfirmModal>[0]) => {
			if (fixtures.captureModals) {
				fixtures.decisions.push(options as (typeof fixtures.decisions)[number])
				return ''
			}
			return actual.openConfirmModal(options)
		},
	}
})

function DocumentPage() {
	const content = useOptionalWorkbenchDocument()!
	const href = useRouterState({ select: (state) => state.location.href })
	useDocumentWorkspace('plugins')
	return (
		<section data-document={content.id}>
			<output>{href}</output>
			<input aria-label="Notes" defaultValue="" />
		</section>
	)
}

function Editor() {
	const document = useOptionalWorkbenchDocument()!
	const router = useRouter()
	const [hidden, setHidden] = useState(false)
	const model = useMemo<EditingModel>(
		() => ({ dirty: false, revision: 0, router, dispose: vi.fn() }),
		[document.id, router],
	)
	useEffect(() => {
		model.setHidden = setHidden
		fixtures.models.set(document.id, model)
		const editor = {
			getState: () => ({ hasUnsavedChanges: model.dirty, token: model.revision }),
			isWritePending: () => false,
			get save() {
				return model.save
			},
		}
		document.state.editor = editor
		return () => {
			if (document.state.editor === editor) document.state.editor = undefined
		}
	}, [document.state, document.id, model])
	return (
		<Activity mode={hidden ? 'hidden' : 'visible'}>
			<EditorResources model={model}>
				<input
					aria-label={`draft ${document.id}`}
					defaultValue="draft"
					onInput={() => {
						model.dirty = true
						model.revision++
					}}
				/>
			</EditorResources>
		</Activity>
	)
}

function EditorResources({ model, children }: { model: EditingModel; children: ReactNode }) {
	const content = useContent()
	useEffect(
		() =>
			content.runEffect(({ defer }) => {
				defer(model.dispose)
			}),
		[content, model],
	)
	return children
}

const cleanups: Array<() => void | Promise<void>> = []

beforeEach(() => {
	prepareNativeWorkbenchDom()
	fixtures.pageKind = 'document'
	fixtures.captureModals = false
	fixtures.pluginLabel = 'FontsPlugin'
})

afterEach(async () => {
	await act(async () => {
		for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
	})
	window.history.replaceState(null, '', '/')
	window.localStorage.clear()
	document.body.replaceChildren()
	fixtures.models.clear()
	fixtures.decisions.length = 0
	vi.useRealTimers()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

describe('workspace documents and snapshot persistence', () => {
	const basepath = '/__pluxel/workbench'
	const storageKey = workspaceStorageKey(basepath)

	async function mountDocuments(
		href: string,
		{
			browser = false,
			storage,
		}: {
			browser?: boolean
			storage?: WorkspaceSnapshotStorage
		} = {},
	) {
		const workspace = new WorkspaceSession({ basepath, storage })
		const { container, root } = await renderWorkspace(
			workspace,
			<>
				<WorkspacePersistence />
				<Workbench instance={workspace.workbench} />
			</>,
		)
		let closed = false
		const close = async () => {
			if (closed) return
			closed = true
			await act(async () => {
				root.unmount()
				await workspace.dispose()
			})
		}
		cleanups.push(close)
		if (browser) window.history.replaceState(null, '', href)
		await act(async () => workspace.start(href, browser))
		return { workspace, container, close }
	}

	function notes(container: HTMLElement, id: string): HTMLInputElement {
		const field = container.querySelector<HTMLInputElement>(`[data-document="${id}"] input`)
		if (!field) throw new Error(`Missing notes for ${id}`)
		return field
	}

	it('moves the current document to a new location without adding a tab or changing the URL when a tool gains focus', async () => {
		const { workspace, container } = await mountDocuments(`${basepath}/logs`, { browser: true })
		const { id } = workspace.workbench.getActiveDocument()!
		const push = vi.spyOn(window.history, 'pushState')
		const location = `${basepath}/security?view=permissions#roles`
		await act(async () =>
			workspace.documents.get(id)!.navigate!({ href: '/security?view=permissions#roles' }),
		)
		expect(
			workspace.workbench.getDocuments().map((document) => [document.id, document.href]),
		).toEqual([[id, location]])
		expect(window.location.href).toBe(new URL(location, window.location.origin).href)
		expect(push).toHaveBeenCalledOnce()

		await act(async () => {
			await workspace.showTool()
		})
		const search = container.querySelector<HTMLInputElement>('[aria-label="Search plugins"]')!
		await act(async () => search.focus())
		expect(workspace.workbench.getContext().focusedContentId).toBe('navigation')
		expect(workspace.workbench.getActiveDocument()?.id).toBe(id)
		expect(push).toHaveBeenCalledOnce()
	})

	it('reopens two docked documents with their own routes and titles after a browser reload', async () => {
		const start = `${basepath}/logs?filter=warning#live`
		const { workspace, container, close } = await mountDocuments(start)
		const first = workspace.workbench.getActiveDocument()!
		const original = notes(container, first.id)
		original.value = 'local editing state'
		original.closest('section')!.scrollTop = 150
		const second = await openDocument(workspace, '/security?view=audit#summary', true)
		await act(async () => {
			await workspace.workbench.dispatch(
				Actions.moveNode(first.id, first.containerId!, DockLocation.RIGHT, -1),
			)
			await workspace.workbench.dispatch(Actions.renameTab(first.id, 'Investigating alerts'))
			await workspace.workbench.dispatch(Actions.setTabPinned(first.id, true))
		})
		expect(notes(container, first.id)).toBe(original)
		expect(original.value).toBe('local editing state')
		expect(original.closest('section')?.scrollTop).toBe(150)
		expect(original.closest('section')?.querySelector('output')?.value).toBe(
			'/logs?filter=warning#live',
		)
		expect(notes(container, second).value).toBe('')
		const group = workspace.workbench.getDocument(first.id)?.containerId
		expect(group).not.toBe(first.containerId)
		window.dispatchEvent(new Event('pagehide'))
		expect(localStorage.getItem(storageKey)).not.toBeNull()
		await close()

		const restored = await mountDocuments(`${basepath}/security?view=audit#summary`)
		const documents = restored.workspace.workbench.getDocuments()
		expect(documents).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: first.id,
					href: start,
					title: 'Investigating alerts',
					containerId: group,
				}),
				expect.objectContaining({ id: second, href: `${basepath}/security?view=audit#summary` }),
			]),
		)
		expect(restored.workspace.workbench.getDocument(first.id)?.node.isPinned()).toBe(true)
		expect(notes(restored.container, first.id).value).toBe('')
		expect(localStorage.getItem(workspaceStorageKey('/'))).toBeNull()
	})

	it('retains a recoverable snapshot until the operator chooses to reset it', () => {
		const raw = '{unreadable layout'
		localStorage.setItem(storageKey, raw)
		const storage = new WorkspaceSnapshotStorage(storageKey)
		expect(() => new WorkspaceSession({ basepath, storage })).toThrow(WorkspaceRestoreError)
		storage.retry()
		expect(localStorage.getItem(storageKey)).toBe(raw)
		expect(storage.reset()).toBe(true)
		expect(new WorkspaceSession({ basepath, storage }).workbench.getDocuments()).toEqual([])
	})

	it('can retry saving the latest layout after browser storage recovers', async () => {
		let recovered = false
		const storage = new WorkspaceSnapshotStorage(storageKey, {
			getItem: (key) => localStorage.getItem(key),
			setItem(key, value) {
				if (!recovered) throw new Error('Storage unavailable')
				localStorage.setItem(key, value)
			},
			removeItem: (key) => localStorage.removeItem(key),
		})
		const { workspace, close } = await mountDocuments(`${basepath}/logs`, { storage })
		window.dispatchEvent(new Event('pagehide'))
		expect(storage.getSnapshot()).toContain('Storage unavailable')
		const second = await openDocument(workspace, '/security', true)
		recovered = true
		await act(async () => storage.retry())
		expect(storage.getSnapshot()).toBeUndefined()
		await close()
		const restored = await mountDocuments(`${basepath}/security`)
		expect(restored.workspace.workbench.getActiveDocument()?.id).toBe(second)
	})

	it('flushes the current layout when the page is hidden and ignores writes after teardown', async () => {
		vi.useFakeTimers()
		const write = vi.spyOn(Storage.prototype, 'setItem')
		const { workspace, close } = await mountDocuments(`${basepath}/logs`)
		const second = await openDocument(workspace, '/security', true)
		await act(async () => workspace.workbench.dispatch(Actions.setTabPinned(second, true)))
		expect(write).not.toHaveBeenCalled()
		vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
		document.dispatchEvent(new Event('visibilitychange'))
		expect(write).toHaveBeenCalledExactlyOnceWith(
			storageKey,
			JSON.stringify(workspace.workbench.createSnapshot()),
		)
		await close()
		localStorage.removeItem(storageKey)
		workspace.storage.schedule()
		workspace.storage.retry()
		window.dispatchEvent(new Event('pagehide'))
		await vi.runOnlyPendingTimersAsync()
		expect(localStorage.getItem(storageKey)).toBeNull()
	})

	it('preserves healthy route content until a route throws and lets the next route recover', async () => {
		function Page() {
			const path = useRouterState({ select: (state) => state.location.pathname })
			return (
				<RouteErrorBoundary pathname={path}>
					<RouteContent path={path} />
				</RouteErrorBoundary>
			)
		}
		function RouteContent({ path }: { path: string }) {
			if (path === '/broken') throw new Error('Route failed')
			return <input aria-label="Notes" data-path={path} />
		}
		const route = createRootRoute({ component: Page })
		const path = createRoute({ getParentRoute: () => route, path: '$', component: () => null })
		const router = createRouter({
			routeTree: route.addChildren([path]),
			history: createMemoryHistory({ initialEntries: ['/healthy'] }),
		})
		const container = document.body.appendChild(document.createElement('div'))
		const root = createRoot(container, { onCaughtError: () => undefined })
		cleanups.push(() => root.unmount())
		const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
		await act(async () => {
			root.render(<RouterProvider router={router} />)
			await router.load()
		})
		const initial = container.querySelector('input')
		const go = (page: string) =>
			act(async () => router.navigate({ to: '/$', params: { _splat: page } }))
		await go('another')
		expect(container.querySelector('input')).toBe(initial)
		await go('broken')
		expect(container.querySelector('[role="alert"]')?.textContent).toBe('页面错误')
		expect(report).toHaveBeenCalledWith(
			'[RouteErrorBoundary] route error',
			expect.objectContaining({ path: '/broken' }),
		)
		await go('recovered')
		expect(container.querySelector('input')?.dataset.path).toBe('/recovered')
	})
})

describe('native document close, save, and departure decisions', () => {
	beforeEach(() => {
		fixtures.pageKind = 'editor'
		fixtures.captureModals = true
	})

	async function fixture(browser = false) {
		const session = new WorkspaceSession({ basepath: '/' })
		if (browser) {
			window.history.replaceState(null, '', '/logs')
			await session.start('/logs', true)
		}
		const { container, root } = await renderWorkspace(session)
		cleanups.push(async () => {
			root.unmount()
			await session.dispose()
		})
		const first = await openDocument(session, '/logs')
		const second = await openDocument(session, '/security')
		return { session, container, first, second }
	}

	async function decide(index: number, confirm: boolean) {
		await act(async () => {
			await vi.waitFor(() => expect(fixtures.decisions[index]).toBeDefined(), { interval: 5 })
			if (confirm) fixtures.decisions[index]!.onConfirm?.()
			else fixtures.decisions[index]!.onCancel?.()
		})
	}

	it('keeps the document editing owner while Activity hides and rebuilds a child resource', async () => {
		const { session, first } = await fixture()
		const model = fixtures.models.get(first)!
		model.dirty = true
		await act(async () => model.setHidden!(true))
		expect(model.dispose).toHaveBeenCalledOnce()
		let closing!: ReturnType<typeof session.workbench.close>
		await act(async () => {
			closing = session.workbench.close(first)
		})
		await decide(0, false)
		await act(async () =>
			expect(await closing).toMatchObject({ status: 'denied', reason: 'decision' }),
		)
		expect(session.workbench.getDocument(first)).not.toBeNull()
		expect(model.dispose).toHaveBeenCalledOnce()
		await act(async () => model.setHidden!(false))
		model.dirty = false
		await act(async () =>
			expect(await session.workbench.close(first)).toMatchObject({
				status: 'applied',
				cleanupErrors: [],
			}),
		)
		expect(model.dispose).toHaveBeenCalledTimes(2)
	})

	it('keeps the whole deletion batch when a later dirty document refuses, even after an earlier save', async () => {
		const { session, first, second, container } = await fixture()
		const firstModel = fixtures.models.get(first)!
		firstModel.dirty = true
		const save = vi.fn(async () => {
			firstModel.dirty = false
			firstModel.revision++
		})
		firstModel.save = save
		fixtures.models.get(second)!.dirty = true
		const firstInput = container.querySelector<HTMLInputElement>(`[aria-label="draft ${first}"]`)!
		firstInput.value = 'business draft'
		let closing!: Promise<boolean>
		await act(async () => {
			closing = session.closeDocuments()
		})
		expect(session.workbench.getDocuments()).toHaveLength(2)
		await decide(0, true)
		await decide(1, false)
		await act(async () => expect(await closing).toBe(false))
		expect(save).toHaveBeenCalledOnce()
		expect(firstModel.dirty).toBe(false)
		expect(session.workbench.getDocuments().map((document) => document.id)).toEqual([first, second])
		expect(container.querySelector(`[aria-label="draft ${first}"]`)).toBe(firstInput)
		expect(firstInput.value).toBe('business draft')
		expect(firstModel.dispose).not.toHaveBeenCalled()
		expect(fixtures.models.get(second)!.dispose).not.toHaveBeenCalled()
	})

	it('rejects the entire batch when an approved editor owner is replaced even with an equal business revision', async () => {
		const { session, first, second } = await fixture()
		const firstModel = fixtures.models.get(first)!
		firstModel.dirty = true
		fixtures.models.get(second)!.dirty = true
		let closing!: Promise<boolean>
		await act(async () => {
			closing = session.closeDocuments()
		})
		await decide(0, true)
		await vi.waitFor(() => expect(fixtures.decisions[1]).toBeDefined(), { interval: 5 })
		const state = session.documents.get(first)!
		state.editor = {
			getState: () => ({ hasUnsavedChanges: true, token: firstModel.revision }),
			isWritePending: () => false,
		}
		await decide(1, true)
		await act(async () => expect(await closing).toBe(false))
		expect(session.workbench.getDocuments().map((document) => document.id)).toEqual([first, second])
		expect(firstModel.dispose).not.toHaveBeenCalled()
	})

	it('rejects the entire batch when remote dirty revokes an approved editing revision at a later wait point', async () => {
		const { session, first, second } = await fixture()
		const firstModel = fixtures.models.get(first)!
		firstModel.dirty = true
		fixtures.models.get(second)!.dirty = true
		let closing!: Promise<boolean>
		await act(async () => {
			closing = session.closeDocuments()
		})
		await decide(0, true)
		await vi.waitFor(() => expect(fixtures.decisions[1]).toBeDefined(), { interval: 5 })
		session.documents.get(first)!.remoteDirty = true
		await decide(1, true)
		await act(async () => expect(await closing).toBe(false))
		expect(session.workbench.getDocuments().map((document) => document.id)).toEqual([first, second])
		expect(firstModel.dispose).not.toHaveBeenCalled()
	})

	it('allows search/hash edits in a dirty document and rejects a pathname departure with no ghost browser history', async () => {
		const { session, first } = await fixture(true)
		await act(async () => session.workbench.activate(first))
		const model = fixtures.models.get(first)!
		model.dirty = true
		await act(async () => {
			await model.router.navigate({ to: '/logs', search: { category: 'error' }, hash: 'tail' })
		})
		expect(fixtures.decisions).toHaveLength(0)
		expect(session.workbench.getDocument(first)?.href).toBe('/logs?category=error#tail')
		const accepted = window.location.href
		await act(async () => {
			void model.router.navigate({ to: '/security' })
		})
		await decide(0, false)
		await vi.waitFor(() => expect(fixtures.decisions).toHaveLength(1), { interval: 5 })
		expect(model.router.state.location.pathname).toBe('/logs')
		expect(window.location.href).toBe(accepted)
		expect(session.workbench.getDocument(first)?.href).toBe('/logs?category=error#tail')
	})

	it('refuses reset before deleting any pinned or protected document, preserving the native model and saved snapshot', async () => {
		const { session, first } = await fixture()
		await act(async () => {
			await session.workbench.dispatch(Actions.setTabPinned(first, true))
		})
		const original = session.workbench.createSnapshot()
		const write = vi.spyOn(session.storage, 'write')
		const dispose = vi.spyOn(session.workbench, 'dispose')
		const report = vi.spyOn(session, 'report').mockImplementation(() => {})
		let resetting!: Promise<boolean>
		await act(async () => {
			resetting = session.resetLayout()
		})
		await decide(0, true)
		await act(async () => expect(await resetting).toBe(false))
		expect(session.workbench.createSnapshot()).toEqual(original)
		expect(write).not.toHaveBeenCalled()
		expect(dispose).not.toHaveBeenCalled()
		expect(report).toHaveBeenCalledWith(
			expect.objectContaining({ message: expect.stringContaining('解除固定或关闭保护') }),
		)
	})

	it('accepts unchanged save and discard decisions, terminates content and releases beforeunload protection', async () => {
		const { session, first, second } = await fixture()
		const firstModel = fixtures.models.get(first)!
		firstModel.dirty = true
		firstModel.save = vi.fn(async () => {
			firstModel.dirty = false
			firstModel.revision++
		})
		fixtures.models.get(second)!.dirty = true
		window.history.replaceState(null, '', '/security')
		await act(async () => {
			await session.start('/security', false)
		})
		let leaving!: Promise<void>
		await act(async () => {
			leaving = session.leave('/security#left')
		})
		await decide(0, true)
		await decide(1, true)
		await act(async () => {
			await leaving
		})
		await vi.waitFor(() => expect(window.location.hash).toBe('#left'), { interval: 5 })
		expect(firstModel.save).toHaveBeenCalledOnce()
		expect(firstModel.dirty).toBe(false)
		expect(fixtures.models.get(second)!.dirty).toBe(true)
		expect(session.workbench.getDocuments()).toHaveLength(0)
		expect(firstModel.dispose).toHaveBeenCalledOnce()
		const beforeUnload = new Event('beforeunload', { cancelable: true })
		window.dispatchEvent(beforeUnload)
		expect(beforeUnload.defaultPrevented).toBe(false)
	})
})

describe('Pluxel native workspace menus', () => {
	beforeEach(() => {
		fixtures.pageKind = 'menus'
		fixtures.captureModals = false
	})

	function Menus({ session }: { session: WorkspaceSession }) {
		const menu = useNativeMenus(session)
		return (
			<div tabIndex={-1} data-testid="workspace">
				<Workbench instance={session.workbench} native={menu.native} menus={menu.menus} />
			</div>
		)
	}

	async function workspace() {
		const session = new WorkspaceSession()
		const view = await renderWorkspace(session, <Menus session={session} />)
		cleanups.push(async () => {
			view.root.unmount()
			await session.dispose()
		})
		return { session, ...view }
	}

	function tab(container: HTMLElement, id: string) {
		const result = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((element) =>
			element.getAttribute('aria-controls')?.endsWith(id),
		)
		if (!result) throw new Error(`Native tab ${id} is missing`)
		return result
	}

	async function context(target: HTMLElement) {
		await act(async () => {
			target.dispatchEvent(
				new MouseEvent('pointerdown', {
					bubbles: true,
					cancelable: true,
					button: 2,
					buttons: 2,
				}),
			)
			target.dispatchEvent(
				new MouseEvent('contextmenu', {
					bubbles: true,
					cancelable: true,
					clientX: 200,
					clientY: 150,
				}),
			)
		})
		expect(document.querySelector('[role="menu"]')).not.toBeNull()
	}

	function menuItem(label: string) {
		const result = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
			(element) => element.textContent?.trim() === label,
		)
		if (!result) throw new Error(`Menu command ${label} is missing`)
		return result
	}

	async function click(element: HTMLElement) {
		await act(async () => {
			element.click()
		})
	}

	async function pressKey(element: HTMLElement, key: string, options: KeyboardEventInit = {}) {
		const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
		await act(async () => {
			element.dispatchEvent(event)
		})
		return event
	}

	function findGroup(session: WorkspaceSession) {
		const model = session.workbench.model
		let group: TabGroupNode | undefined
		model.visitNodes((node) => {
			if (node instanceof TabGroupNode) group = node
		})
		if (!group) throw new Error('Native group is missing')
		return group
	}

	it('duplicates a non-active user-named document through native menus with an automatic title and an isolated draft', async () => {
		const { session, container } = await workspace()
		const source = await openDocument(session, '/logs?filter=error#tail')
		const sourceInput = container.querySelector<HTMLInputElement>(
			`[data-worksplit-content="${source}"] [aria-label="日志输入"]`,
		)!
		sourceInput.value = 'source document draft'
		await act(async () => tab(container, source).focus())
		await pressKey(tab(container, source), 'F2')
		const rename = container.querySelector<HTMLInputElement>(
			'input.flexlayout__tab_button_textbox',
		)!
		rename.value = '用户诊断名称'
		await pressKey(rename, 'Enter', { code: 'Enter' })
		const other = await openDocument(session, '/security?tab=rules#roles')
		const duplicate = vi.spyOn(session.workbench, 'duplicate')
		const copies = new Set<string>()
		for (const [command, split] of [
			['在新标签打开副本', false],
			['在右侧打开副本', true],
		] as const) {
			await act(async () => session.workbench.activate(other))
			await context(tab(container, source))
			expect(session.workbench.getActiveDocument()?.id).toBe(other)
			await click(menuItem(command))
			await act(async () => {
				await vi.waitFor(() => expect(duplicate).toHaveBeenCalledTimes(copies.size + 1), {
					interval: 5,
				})
			})
			const operation = duplicate.mock.results.at(-1)
			expect(operation?.type).toBe('return')
			const result = await operation!.value
			expect(result.status).toBe('applied')
			if (result.status !== 'applied') throw new Error(JSON.stringify(result))
			await act(async () => {
				await vi.waitFor(
					() =>
						expect(session.workbench.getActiveDocument()).toMatchObject({
							id: result.value.document.id,
							href: '/logs?filter=error#tail',
							title: '日志',
							preview: false,
						}),
					{ interval: 5 },
				)
			})
			const copy = session.workbench.getDocument(result.value.document.id)!
			expect(copy.id).not.toBe(source)
			expect(copy.id).not.toBe(other)
			expect(copies.has(copy.id)).toBe(false)
			copies.add(copy.id)
			const model = session.workbench.model
			const sourceNode = model.getNodeById(source) as TabNode
			const copyNode = model.getNodeById(copy.id) as TabNode
			expect(copyNode).toBeInstanceOf(TabNode)
			expect(copyNode.getName()).toBe('日志')
			expect(copyNode.getComponent()).toBe(sourceNode.getComponent())
			expect(copyNode.isPinned()).toBe(false)
			expect(copyNode.getParent()?.getId() === sourceNode.getParent()?.getId()).toBe(!split)
			const copyInput = container.querySelector<HTMLInputElement>(
				`[data-worksplit-content="${copy.id}"] [aria-label="日志输入"]`,
			)!
			expect(copyInput).not.toBeNull()
			expect(copyInput).not.toBe(sourceInput)
			expect(copyInput.value).toBe('draft')
			copyInput.value = `isolated ${command}`
			expect(sourceInput.value).toBe('source document draft')
			expect(container.querySelector(`[data-worksplit-content="${source}"] input`)).toBe(
				sourceInput,
			)
			expect(session.workbench.getDocument(source)).toMatchObject({
				href: '/logs?filter=error#tail',
				title: '用户诊断名称',
			})
			expect(sourceNode.getName()).toBe('用户诊断名称')
			expect(document.querySelector('[role="menu"]')).toBeNull()
		}
		expect(duplicate).toHaveBeenCalledTimes(2)
		expect(duplicate).toHaveBeenNthCalledWith(1, source)
		expect(duplicate).toHaveBeenNthCalledWith(2, source, {
			destination: expect.any(Function),
		})
		expect(session.workbench.getDocuments()).toHaveLength(4)
	})

	it('allows group text editing and palette keyboard activation without triggering menu typeahead', async () => {
		const { session, container } = await workspace()
		const id = await openDocument(session, '/logs')
		await context(tab(container, id))
		const grouping = vi.spyOn(session.workbench, 'dispatch')
		await click(menuItem('加入新分组'))
		await act(async () => {
			expect(await grouping.mock.results.at(-1)!.value).toMatchObject({ status: 'applied' })
		})
		await context(container.querySelector<HTMLElement>('.flexlayout__group_pill')!)
		const name = container.querySelector<HTMLInputElement>('input[aria-label="分组名称"]')!
		expect(document.activeElement).toBe(name)
		name.value = 'Diagnostics group'
		const space = await pressKey(name, ' ')
		const left = await pressKey(name, 'ArrowLeft')
		expect(space.defaultPrevented).toBe(false)
		expect(left.defaultPrevented).toBe(false)
		expect(document.activeElement).toBe(name)
		await pressKey(name, 'Enter')
		expect(findGroup(session).getName()).toBe('Diagnostics group')
		await context(container.querySelector<HTMLElement>('.flexlayout__group_pill')!)
		const colors = [
			...container.querySelectorAll<HTMLButtonElement>('.flexlayout__group_color_picker_swatch'),
		]
		await act(async () => {
			colors[0]!.focus()
		})
		await pressKey(colors[0]!, 'ArrowRight')
		expect(document.activeElement).toBe(colors[1])
		const activateColor = await pressKey(colors[1]!, 'Enter')
		expect(activateColor.defaultPrevented).toBe(false)
		await click(colors[1]!)
		expect(findGroup(session).getColor()).toBe('#dd8a4a')
		expect(document.querySelector('[role="menu"]')).not.toBeNull()
		await pressKey(colors[1]!, 'Escape')
		expect(document.querySelector('[role="menu"]')).toBeNull()
	})

	it('opens a focused tab menu by keyboard and honors the real dirty close decision', async () => {
		const { session, container } = await workspace()
		const id = await openDocument(session, '/logs')
		const state = session.documents.get(id)!
		await act(async () => {
			state.editor = {
				getState: () => ({ hasUnsavedChanges: true, token: 1 }),
				isWritePending: () => false,
			}
			session.notifyContentState()
		})
		const target = tab(container, id)
		await act(async () => target.focus())
		await pressKey(target, 'F10', { shiftKey: true })
		expect(document.querySelector('[role="menu"]')).not.toBeNull()
		await click(menuItem('关闭标签'))
		const cancel = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
			(button) => button.textContent === '保留文档',
		)!
		expect(cancel).toBeDefined()
		await click(cancel)
		expect(session.workbench.getDocument(id)).not.toBeNull()
		expect(container.querySelector('[aria-label="日志输入"]')).not.toBeNull()
	})

	it('uses native split, container focus, content focus, rename, and pinned close protection without replacing document DOM', async () => {
		const { session, container } = await workspace()
		const logs = await openDocument(session, '/logs')
		const security = await openDocument(session, '/security')
		const input = container.querySelector<HTMLInputElement>('[aria-label="安全输入"]')!
		input.value = 'retained security draft'
		await context(tab(container, security))
		await click(menuItem('将标签拆分到右侧'))
		expect(container.querySelector('[aria-label="安全输入"]')).toBe(input)
		expect(input.value).toBe('retained security draft')
		await act(async () => tab(container, logs).focus())
		await pressKey(tab(container, logs), 'F6', { ctrlKey: true })
		expect(document.activeElement).toBe(tab(container, security))
		await pressKey(tab(container, security), 'F6')
		const section = container.querySelector<HTMLElement>(
			'[aria-label="安全中心"] [aria-selected="true"]',
		)!
		expect(document.activeElement).toBe(section)
		await pressKey(section, 'F6')
		expect(document.activeElement).toBe(tab(container, security))
		await act(async () => input.focus())
		await pressKey(input, 'F6')
		expect(document.activeElement).toBe(tab(container, security))
		await pressKey(tab(container, security), 'F2')
		const rename = container.querySelector<HTMLInputElement>(
			'input.flexlayout__tab_button_textbox',
		)!
		expect(rename).not.toBeNull()
		rename.value = 'Security draft'
		await pressKey(rename, 'Enter', { code: 'Enter' })
		expect(session.workbench.getDocument(security)?.title).toBe('Security draft')
		expect(container.querySelector('[aria-label="安全输入"]')).toBe(input)
		await context(tab(container, security))
		await click(menuItem('固定标签（分组中的标签会移出分组）'))
		const close = await pressKey(tab(container, security), 'Delete', { ctrlKey: true })
		expect(close.defaultPrevented).toBe(false)
		expect(session.workbench.getDocument(security)).not.toBeNull()
		await context(tab(container, security))
		expect(menuItem('关闭标签').getAttribute('aria-disabled')).toBe('true')
	})

	it('closes the current whole group, including a member added after the menu opened', async () => {
		const { session, container } = await workspace()
		const logs = await openDocument(session, '/logs')
		const security = await openDocument(session, '/security')
		await act(async () => {
			await session.workbench.dispatch(Actions.addTabToNewGroup(logs, 'Diagnostics'))
		})
		const group = findGroup(session)
		await context(container.querySelector<HTMLElement>('.flexlayout__group_pill')!)
		await act(async () => {
			await session.workbench.dispatch(
				Actions.moveNode(security, group.getId(), DockLocation.CENTER, -1),
			)
		})
		await click(menuItem('关闭整个标签容器（含折叠分组）'))
		expect(session.workbench.getDocuments()).toHaveLength(0)
		expect(container.querySelector('[aria-label="日志输入"]')).toBeNull()
		expect(container.querySelector('[aria-label="安全输入"]')).toBeNull()
	})

	it('closes a menu when its native tab moves to another container and ignores retained callbacks', async () => {
		const { session, container } = await workspace()
		const logs = await openDocument(session, '/logs')
		await openDocument(session, '/security')
		const input = container.querySelector('[aria-label="日志输入"]')!
		await context(tab(container, logs))
		const stale = menuItem('关闭标签')
		const target = (session.workbench.model.getNodeById(logs) as TabNode).getParent()!.getId()
		await act(async () => {
			await session.workbench.dispatch(Actions.moveNode(logs, target, DockLocation.RIGHT, -1))
		})
		expect(document.querySelector('[role="menu"]')).toBeNull()
		await act(async () => {
			await vi.waitFor(
				() => expect(document.activeElement).toBe(container.querySelector('.worksplit-workbench')),
				{ interval: 5 },
			)
		})
		await click(stale)
		expect(session.workbench.getDocument(logs)).not.toBeNull()
		expect(container.querySelector('[aria-label="日志输入"]')).toBe(input)
	})

	it('uses the native overflow candidates and selection callback with keyboard focus return', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		const { session, container } = await workspace()
		vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
			this: HTMLElement,
		) {
			if (this.matches('[role="tab"]')) return new DOMRect(800, 0, 120, 30)
			if (this.classList.contains('flexlayout__tabset_tabbar_inner'))
				return new DOMRect(0, 0, 260, 34)
			return new DOMRect(0, 0, 1200, 800)
		})
		const logs = await openDocument(session, '/logs')
		await openDocument(session, '/security')
		await act(() => vi.runOnlyPendingTimersAsync())
		const overflow = container.querySelector<HTMLButtonElement>('.flexlayout__tab_button_overflow')!
		expect(overflow).not.toBeNull()
		await click(overflow)
		expect(document.querySelector('[role="menu"]')?.getAttribute('aria-label')).toBe('查看溢出标签')
		const items = [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')]
		expect(items.map((item) => item.textContent)).toContain(
			session.workbench.getDocument(logs)?.title,
		)
		expect(
			items.some((item) => item.classList.contains('flexlayout__popup_menu_item--selected')),
		).toBe(true)
		await pressKey(items[0]!, 'End')
		expect(document.activeElement).toBe(items.at(-1))
		await pressKey(document.activeElement as HTMLElement, 'Home')
		await pressKey(document.activeElement as HTMLElement, 'Enter')
		expect(session.workbench.getActiveDocument()?.id).toBe(logs)
		expect(document.querySelector('[role="menu"]')).toBeNull()
		expect(document.activeElement).toBe(overflow)
	})
})

describe('plugin document native titles', () => {
	const owner: PluginNodeAddress = {
		definition: {
			entry: { kind: 'package-root', packageName: '@test/plugin-title' },
			exportName: 'FontsPlugin',
		},
		variant: 'default',
	}

	async function mountTitle(snapshot?: unknown) {
		const session = new WorkspaceSession({ basepath: '/', snapshot })
		const view = await renderWorkspace(session)
		let disposed = false
		const dispose = async () => {
			if (disposed) return
			disposed = true
			view.root.unmount()
			await session.dispose()
		}
		cleanups.push(dispose)
		let id: string
		if (snapshot === undefined) id = await openDocument(session, buildPluginDetailHref(owner))
		else {
			await act(async () => {
				const result = await session.workbench.start()
				if (result.status !== 'applied') throw new Error(JSON.stringify(result))
			})
			id = session.workbench.getActiveDocument()!.id
		}
		return { session, id, dispose, ...view }
	}

	it('updates automatic native titles on label refresh and preserves a subsequent user rename', async () => {
		const { session, id } = await mountTitle()
		expect(session.workbench.getDocument(id)?.title).toBe('FontsPlugin')
		await act(async () => {
			fixtures.pluginLabel = 'Updated Fonts'
			fixtures.refreshPluginTitle()
		})
		expect(session.workbench.getDocument(id)?.title).toBe('Updated Fonts')
		await act(async () => {
			await session.workbench.dispatch(Actions.renameTab(id, 'My font notes'))
		})
		await act(async () => {
			fixtures.pluginLabel = 'New server label'
			fixtures.refreshPluginTitle()
		})
		expect(session.workbench.getDocument(id)?.title).toBe('My font notes')
	})

	it('starts native copies with automatic titles and restores the source manual title separately', async () => {
		const { session, id, dispose } = await mountTitle()
		await act(async () => {
			await session.workbench.dispatch(Actions.renameTab(id, '我的字体配置'))
			await session.workbench.duplicate(id)
		})
		const copy = session.workbench.getActiveDocument()!
		expect(copy.id).not.toBe(id)
		expect(copy.title).toBe('FontsPlugin')
		expect(session.workbench.getDocument(id)?.title).toBe('我的字体配置')
		const snapshot = session.workbench.createSnapshot()
		await act(async () => {
			await dispose()
		})
		const restored = await mountTitle(snapshot)
		expect(restored.session.workbench.getDocuments()).toHaveLength(2)
		expect(restored.session.workbench.getActiveDocument()?.id).toBe(copy.id)
		expect(restored.session.workbench.getDocument(copy.id)?.title).toBe('FontsPlugin')
		expect(restored.session.workbench.getDocument(id)?.title).toBe('我的字体配置')
		await act(async () => {
			fixtures.pluginLabel = 'Renamed Fonts'
			fixtures.refreshPluginTitle()
		})
		expect(restored.session.workbench.getDocument(copy.id)?.title).toBe('Renamed Fonts')
		expect(restored.session.workbench.getDocument(id)?.title).toBe('我的字体配置')
	})

	it('replaces the accepted native default when plugin details arrive after the route mounts', async () => {
		fixtures.pluginLabel = undefined
		const { session, id } = await mountTitle()
		expect(session.workbench.getDocument(id)?.title).toBe('插件详情')
		await act(async () => {
			fixtures.pluginLabel = 'FontsPlugin'
			fixtures.refreshPluginTitle()
		})
		expect(session.workbench.getDocument(id)?.title).toBe('FontsPlugin')
		await act(async () => fixtures.refreshPluginTitle())
		expect(session.workbench.getDocument(id)?.title).toBe('FontsPlugin')
	})
})
