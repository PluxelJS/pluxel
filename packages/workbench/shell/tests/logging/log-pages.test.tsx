// @vitest-environment jsdom

import { controlCatalog, controlStatus } from '../fixtures/plugin-controls'
import { MantineProvider } from '@mantine/core'
import {
	formatPluginNodeReference,
	parsePluginNodeReference,
	type PluginNodeAddress,
} from '@pluxel/core'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LogListProps } from '../../src/app/log_viewer/LogList'
import { LogsPage } from '../../src/app/log_viewer/LogsPage'
import { createLogStreamStore } from '../../src/app/log_viewer/logStreamStore'
import type { LogStreamState } from '../../src/app/log_viewer/useLogStream'
import { ConsoleLogsTool } from '../../src/app/workbench/ConsoleLogsTool'
import { WorkbenchNavigationProvider } from '../../src/app/workbench/context'
import type { WorkspaceSession } from '../../src/app/workbench/session'
import { WorkspaceSessionProvider } from '../../src/app/workbench/workspaceContext'
import type { LogStreamMeta, RuntimeLogLine } from '../../src/runtime'
import { prepareNativeWorkbenchDom } from '../fixtures/native-workbench'

const state = vi.hoisted(() => ({
	client: undefined as Record<string, never> | undefined,
	overview: undefined as ReturnType<typeof controlCatalog> | undefined,
	stream: undefined as unknown as LogStreamState,
	useLogStreamSpy: vi.fn(),
}))

vi.mock('../../src/runtime', () => ({
	useOptionalRuntimeManagementClient: () => state.client,
}))
vi.mock('../../src/app/plugins/pluginOverview', () => ({
	usePluginOverview: () => ({ overview: state.overview }),
}))
vi.mock('../../src/app/log_viewer/useLogStream', () => ({
	useLogStream: (input: unknown) => {
		state.useLogStreamSpy(input)
		return state.stream
	},
}))
vi.mock('../../src/app/log_viewer/LogFilters', () => ({ LogFilters: () => null }))
vi.mock('../../src/app/log_viewer/LogPolicyPopover', () => ({ LogPolicyPopover: () => null }))
// Real row rendering/virtualization has its own suite; expose selection, follow, and scroll-away triggers here.
vi.mock('../../src/app/log_viewer/LogList', () => ({
	LogList: ({ store, onSelect, follow, onFollowChange }: LogListProps) => (
		<div aria-label="日志列表" data-follow={String(follow)}>
			{store.toArray().map((entry) => (
				<button type="button" key={`${entry.epoch}:${entry.seq}`} onClick={() => onSelect(entry)}>
					{entry.msg}
				</button>
			))}
			<button type="button" onClick={() => onFollowChange(false)}>
				模拟向上滚动
			</button>
			{!follow && (
				<button type="button" onClick={() => onFollowChange(true)}>
					回到最新
				</button>
			)}
		</div>
	),
}))
vi.mock('@worksplit/react', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@worksplit/react')>()
	return {
		...actual,
		useWorkbenchState: (
			_workbench: unknown,
			selector: (state: { activeDocumentId: string }) => unknown,
		) => selector({ activeDocumentId: 'doc-1' }),
	}
})

let root: Root | undefined
let host: HTMLDivElement

beforeEach(() => {
	prepareNativeWorkbenchDom()
	state.useLogStreamSpy.mockReset()
	host = document.body.appendChild(document.createElement('div'))
})

afterEach(async () => {
	if (root) await act(async () => root!.unmount())
	root = undefined
	document.body.replaceChildren()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

describe('ConsoleLogsTool', () => {
	const alpha = parsePluginNodeReference('package:pkg-alpha::AlphaPlugin')
	const beta = parsePluginNodeReference('package:pkg-beta::BetaPlugin')

	beforeEach(() => {
		const activeStore = createLogStreamStore(200)
		state.client = {}
		state.overview = controlCatalog([
			{ ...controlStatus(alpha), label: { title: 'Alpha Plugin', text: 'Alpha Plugin' } },
			{ ...controlStatus(beta), label: { title: 'Beta Plugin', text: 'Beta Plugin' } },
		])
		state.stream = {
			store: activeStore,
			status: 'live',
			error: null,
			meta: null,
			clear: () => activeStore.clear(),
			retry: vi.fn(),
		}
	})

	it('auto-tracks active plugin switches and prefers opening /logs tab for all logs or scoped logs', async () => {
		let currentOwner: PluginNodeAddress | undefined = alpha
		const listeners = new Set<() => void>()
		let revision = 0
		const openTab = vi.fn()
		const session = {
			workbench: {},
			documents: new Map([['doc-1', { plugin: currentOwner }]]),
			isToolVisible: () => true,
			subscribeContentState: (listener: () => void) => {
				listeners.add(listener)
				return () => listeners.delete(listener)
			},
			getContentRevision: () => revision,
		} as unknown as WorkspaceSession

		const notifyOwner = (next: PluginNodeAddress | undefined) => {
			currentOwner = next
			;(session.documents as Map<string, { plugin?: PluginNodeAddress }>).set('doc-1', {
				plugin: next,
			})
			revision++
			for (const listener of listeners) listener()
		}

		root = createRoot(host)
		await act(async () =>
			root!.render(
				<MantineProvider env="test">
					<WorkspaceSessionProvider value={session}>
						<WorkbenchNavigationProvider value={{ navigate: vi.fn(), openTab }}>
							<ConsoleLogsTool />
						</WorkbenchNavigationProvider>
					</WorkspaceSessionProvider>
				</MantineProvider>,
			),
		)

		expect(host.textContent).toContain('Alpha Plugin')
		expect(state.useLogStreamSpy.mock.calls.at(-1)?.[0].filter).toEqual({ plugin: alpha })

		const pluginTagBtn = [...host.querySelectorAll('button')].find((btn) =>
			btn.textContent?.includes('Alpha Plugin'),
		)
		expect(pluginTagBtn).toBeDefined()
		await act(async () => pluginTagBtn!.click())
		expect(openTab).toHaveBeenLastCalledWith({
			path: `/logs?plugin=${encodeURIComponent(formatPluginNodeReference(alpha))}`,
			title: expect.stringContaining('Alpha Plugin'),
		})

		const allLogsBtn = [...host.querySelectorAll('button')].find((btn) =>
			btn.textContent?.includes('全部日志'),
		)
		expect(allLogsBtn).toBeDefined()
		await act(async () => allLogsBtn!.click())
		expect(openTab).toHaveBeenLastCalledWith({
			path: '/logs',
			title: '日志',
		})

		await act(async () => notifyOwner(beta))
		expect(host.textContent).toContain('Beta Plugin')
		expect(state.useLogStreamSpy.mock.calls.at(-1)?.[0].filter).toEqual({ plugin: beta })

		await act(async () => notifyOwner(undefined))
		expect(host.textContent).toContain('全局实时')
		expect(state.useLogStreamSpy.mock.calls.at(-1)?.[0].filter).toEqual({})
	})
})

describe('log document reading interactions', () => {
	let store: ReturnType<typeof createLogStreamStore>
	const meta: LogStreamMeta = {
		streamId: 'default',
		bootId: 'first',
		epoch: 1,
		headSeq: '1',
		tailSeq: '1',
		nextSeq: '2',
		count: 1,
		retention: { windowLines: 100 },
	}

	function line(seq: number, epoch = 1, msg = `message-${seq}`): RuntimeLogLine {
		return {
			streamId: 'default',
			category: [],
			epoch,
			seq: String(seq),
			ts: 1000,
			level: 'info',
			msg,
			props: { request: 'retained-detail' },
		}
	}

	beforeEach(() => {
		state.client = undefined
		state.overview = undefined
		store = createLogStreamStore(100)
		store.append([line(1)])
		state.stream = {
			store,
			meta: { ...meta },
			status: 'live',
			error: null,
			clear: vi.fn(() => store.clear()),
			retry: vi.fn(),
		}
	})

	async function mountDocument() {
		root = createRoot(host)
		// No management client is provided: document controls must use the reader's local clear,
		// never obtain a backend mutation capability of their own.
		await act(async () =>
			root!.render(
				<MantineProvider env="test">
					<WorkbenchNavigationProvider value={{ navigate: vi.fn(), openTab: vi.fn() }}>
						<LogsPage search={{}} />
					</WorkbenchNavigationProvider>
				</MantineProvider>,
			),
		)
	}

	async function click(text: string) {
		const button = [...host.querySelectorAll('button')].find((item) => item.textContent === text)
		expect(button, `button ${text}`).toBeDefined()
		await act(async () => button!.click())
	}

	const details = () => host.querySelector('[aria-label="关闭日志详情"]')
	const following = () => host.querySelector('[aria-label="日志列表"]')?.getAttribute('data-follow')

	it('opens details on demand and drops the old record when epoch or boot changes', async () => {
		await mountDocument()
		expect(details()).toBeNull()
		await click('message-1')
		expect(details()).not.toBeNull()
		expect(host.textContent).toContain('retained-detail')
		for (const next of [
			{ epoch: 2, bootId: 'first' },
			{ epoch: 2, bootId: 'restarted' },
		]) {
			const message = `${next.bootId}-${next.epoch}`
			await act(async () => {
				state.stream.meta = { ...meta, ...next }
				store.clear()
				store.append([line(1, next.epoch, message)])
			})
			expect(details()).toBeNull()
			expect(host.textContent).not.toContain('retained-detail')
			await click(message)
			expect(details()).not.toBeNull()
		}
	})

	it('keeps paused reading and details while new rows arrive, then resumes or clears only this display', async () => {
		await mountDocument()
		await click('message-1')
		await click('模拟向上滚动')
		expect(following()).toBe('false')
		await act(async () => store.append([line(2)]))
		expect(details()).not.toBeNull()
		expect(host.textContent).toContain('已暂停跟随')
		expect(host.textContent).toContain('message-2')
		await click('回到最新')
		expect(following()).toBe('true')
		await click('清空显示')
		expect(state.stream.clear).toHaveBeenCalledOnce()
		expect(state.stream.retry).not.toHaveBeenCalled()
		expect(store.length).toBe(0)
		expect(details()).toBeNull()
		await act(async () => store.append([line(3)]))
		expect(host.textContent).toContain('message-3')
		expect(following()).toBe('true')
	})
})
