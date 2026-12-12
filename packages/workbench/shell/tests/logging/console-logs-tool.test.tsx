// @vitest-environment jsdom
import { MantineProvider } from '@mantine/core'
import {
	formatPluginNodeReference,
	parsePluginNodeReference,
	type PluginNodeAddress,
} from '@pluxel/core'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeLogLine } from '../../src/runtime'
import { createLogStreamStore } from '../../src/app/log_viewer/logStreamStore'
import { LogList } from '../../src/app/log_viewer/LogList'
import { ConsoleLogsTool } from '../../src/app/workbench/ConsoleLogsTool'
import { WorkbenchNavigationProvider } from '../../src/app/workbench/context'
import { WorkspaceSessionProvider } from '../../src/app/workbench/workspaceContext'
import type { WorkspaceSession } from '../../src/app/workbench/session'
import { prepareNativeWorkbenchDom } from '../fixtures/native-workbench'

const alpha = parsePluginNodeReference('package:pkg-alpha::AlphaPlugin')
const beta = parsePluginNodeReference('package:pkg-beta::BetaPlugin')

const useLogStreamSpy = vi.fn()
let activeStore = createLogStreamStore(200)
let currentOwner: PluginNodeAddress | undefined = alpha

vi.mock('../../src/runtime', () => ({
	useOptionalRuntimeManagementClient: () => ({}),
}))

vi.mock('../../src/app/plugins/pluginOverview', () => ({
	usePluginOverview: () => ({
		overview: {
			status: {
				statuses: [
					{ address: alpha, label: 'Alpha Plugin' },
					{ address: beta, label: 'Beta Plugin' },
				],
			},
		},
	}),
}))

vi.mock('../../src/app/log_viewer/useLogStream', () => ({
	useLogStream: (input: { filter: { plugin?: PluginNodeAddress } }) => {
		useLogStreamSpy(input)
		return {
			store: activeStore,
			status: 'live' as const,
			error: null,
			meta: null,
			clear: () => activeStore.clear(),
			retry: vi.fn(),
		}
	},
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

function makeLine(
	seq: number,
	msg = `msg-${seq}`,
	level: RuntimeLogLine['level'] = 'info',
): RuntimeLogLine {
	return {
		streamId: 'default',
		category: [],
		epoch: 1,
		seq: String(seq),
		ts: 1000 + seq,
		level,
		msg,
	}
}

let root: Root | undefined
let host: HTMLDivElement

beforeEach(() => {
	prepareNativeWorkbenchDom()
	activeStore = createLogStreamStore(200)
	currentOwner = alpha
	useLogStreamSpy.mockReset()
	host = document.body.appendChild(document.createElement('div'))
})

afterEach(async () => {
	if (root) await act(async () => root!.unmount())
	root = undefined
	document.body.replaceChildren()
	vi.restoreAllMocks()
})

describe('ConsoleLogsTool & LogList floating follow tag', () => {
	it('auto-tracks active plugin switches and prefers opening /logs tab for all logs or scoped logs', async () => {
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
		expect(useLogStreamSpy.mock.calls.at(-1)?.[0].filter).toEqual({ plugin: alpha })

		// Clicking the plugin scope tag opens full logs tab for this plugin.
		const pluginTagBtn = [...host.querySelectorAll('button')].find((btn) =>
			btn.textContent?.includes('Alpha Plugin'),
		)
		expect(pluginTagBtn).toBeDefined()
		await act(async () => pluginTagBtn!.click())
		expect(openTab).toHaveBeenLastCalledWith({
			path: `/logs?plugin=${encodeURIComponent(formatPluginNodeReference(alpha))}`,
			title: expect.stringContaining('Alpha Plugin'),
		})

		// Clicking "全部日志" opens full /logs tab without plugin filter.
		const allLogsBtn = [...host.querySelectorAll('button')].find((btn) =>
			btn.textContent?.includes('全部日志'),
		)
		expect(allLogsBtn).toBeDefined()
		await act(async () => allLogsBtn!.click())
		expect(openTab).toHaveBeenLastCalledWith({
			path: '/logs',
			title: '日志',
		})

		// Switching active plugin automatically switches stream filter to Beta.
		await act(async () => notifyOwner(beta))
		expect(host.textContent).toContain('Beta Plugin')
		expect(useLogStreamSpy.mock.calls.at(-1)?.[0].filter).toEqual({ plugin: beta })

		// Switching to a non-plugin page falls back seamlessly to global live logs.
		await act(async () => notifyOwner(undefined))
		expect(host.textContent).toContain('全局实时')
		expect(useLogStreamSpy.mock.calls.at(-1)?.[0].filter).toEqual({})
	})

	it('shows a floating follow tag with new line count when scrolled away and resumes on click', async () => {
		const store = createLogStreamStore(200)
		store.append([makeLine(1), makeLine(2)])
		const onFollowChange = vi.fn()
		root = createRoot(host)

		const renderList = async (follow: boolean) => {
			await act(async () =>
				root!.render(
					<MantineProvider env="test">
						<div style={{ height: 240, display: 'flex' }}>
							<LogList
								store={store}
								onSelect={vi.fn()}
								follow={follow}
								onFollowChange={onFollowChange}
							/>
						</div>
					</MantineProvider>,
				),
			)
		}

		await renderList(true)
		expect(host.querySelector('[data-plx-follow-tag="true"]')).toBeNull()

		await renderList(false)
		let tag = host.querySelector<HTMLButtonElement>('[data-plx-follow-tag="true"]')
		expect(tag).not.toBeNull()
		expect(tag!.textContent).toContain('回到最新')

		await act(async () => {
			store.append([makeLine(3), makeLine(4), makeLine(5)])
		})
		tag = host.querySelector<HTMLButtonElement>('[data-plx-follow-tag="true"]')
		expect(tag!.textContent).toContain('+3')

		await act(async () => tag!.click())
		expect(onFollowChange).toHaveBeenCalledWith(true)
	})
})
