// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import type { PluginNodeAddress } from '@pluxel/core'
import type {
	RuntimeLogEvent,
	RuntimeLogLine,
	RuntimeManagementClient,
	VersionedPluginLogPolicySnapshot,
} from '@pluxel/services/management/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LogList } from '../../src/app/log_viewer/LogList'
import { LogPolicyPopover } from '../../src/app/log_viewer/LogPolicyPopover'
import { LogPreview } from '../../src/app/log_viewer/LogPreview'
import { createLogStreamStore } from '../../src/app/log_viewer/logStreamStore'
import { createManagementQueryClient, managementQueryKeys } from '../../src/app/managementQuery'
import { RuntimeManagementClientProvider } from '../../src/runtime'
import { prepareNativeWorkbenchDom } from '../fixtures/native-workbench'
import { installAnimationFrames } from './animation-frames'

vi.mock('../../src/theme', () => ({
	useThemeModel: () => ({
		log: {
			listStripe: 'transparent',
			levels: { info: 'blue', default: 'gray' },
			rowSelectedBg: 'silver',
			ansi16: ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'],
		},
	}),
}))

vi.mock('@mantine/core', async (importOriginal) => {
	const original = await importOriginal<typeof import('@mantine/core')>()
	return {
		...original,
		Select: ({
			value,
			onChange,
			data,
			...props
		}: {
			value: string
			onChange: (value: string) => void
			data: { value: string; label: string }[]
			'aria-label': string
			disabled?: boolean
		}) => (
			<select
				aria-label={props['aria-label']}
				disabled={props.disabled}
				value={value}
				onChange={(e) => onChange(e.currentTarget.value)}
			>
				{data.map((item) => (
					<option key={item.value} value={item.value}>
						{item.label}
					</option>
				))}
			</select>
		),
	}
})

const roots: Root[] = []
const queryClients: ReturnType<typeof createManagementQueryClient>[] = []

afterEach(async () => {
	await act(async () => {
		for (const root of roots.splice(0)) root.unmount()
	})
	for (const client of queryClients.splice(0)) client.clear()
	document.body.replaceChildren()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

describe('plugin log preview', () => {
	const owner: PluginNodeAddress = {
		definition: {
			entry: { kind: 'package-root', packageName: '@test/bots' },
			exportName: 'BotPlugin',
		},
		variant: 'fork',
		forkId: 'east',
	}
	const meta = {
		streamId: 'default',
		bootId: 'test',
		epoch: 1,
		headSeq: '100',
		tailSeq: '9000',
		nextSeq: '9001',
		count: 8901,
		retention: { windowLines: 10000 },
	}
	let frames: ReturnType<typeof installAnimationFrames>

	beforeEach(() => {
		prepareNativeWorkbenchDom()
		frames = installAnimationFrames()
	})

	function line(seq: number): RuntimeLogLine {
		return {
			streamId: 'default',
			epoch: 1,
			seq: String(seq),
			ts: 1,
			level: 'info',
			category: ['test'],
			msg: `event-${seq}`,
			plugin: owner,
		}
	}

	async function mountPreview(client: RuntimeManagementClient) {
		const container = document.body.appendChild(document.createElement('div'))
		const root = createRoot(container)
		roots.push(root)
		await act(async () => {
			root.render(
				<MantineProvider env="test">
					<RuntimeManagementClientProvider client={client}>
						<LogPreview owner={owner} />
					</RuntimeManagementClientProvider>
				</MantineProvider>,
			)
		})
		return { root, container }
	}

	function rows(container: HTMLElement) {
		return [...container.querySelectorAll('li')].map(
			(row) => row.textContent?.match(/event-\d+/)?.[0],
		)
	}

	it('starts at the filtered tail and follows RPC pages through the snapshot boundary', async () => {
		let observe!: (event: RuntimeLogEvent) => void
		const dispose = vi.fn()
		const range = vi.fn(
			async (_stream: string, input: { fromSeq?: string; limit: number; filter: unknown }) => {
				expect(input.filter).toMatchObject({ plugin: owner })
				const pages: Record<string, { nextSeq: string; lines: RuntimeLogLine[] }> = {
					'102': { nextSeq: '2000', lines: Array.from({ length: 4 }, (_, i) => line(102 + i)) },
					'2000': { nextSeq: '4000', lines: [] },
					'4000': { nextSeq: '6000', lines: Array.from({ length: 6 }, (_, i) => line(4000 + i)) },
					'6000': { nextSeq: '9001', lines: [] },
				}
				const fromSeq = input.fromSeq ?? '102'
				const page = pages[fromSeq]
				if (!page) throw new Error(`Unexpected cursor ${input.fromSeq}`)
				return { ok: true, streamId: 'default', epoch: 1, fromSeq, ...page }
			},
		)
		const follow = vi.fn(async (_input: unknown, observer: typeof observe) => {
			observe = observer
			return { [Symbol.dispose]: dispose }
		})
		const client = {
			logs: { follow, meta: vi.fn(async () => meta), range },
		} as unknown as RuntimeManagementClient
		const { container, root } = await mountPreview(client)
		await frames.flush()
		expect(follow).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				streamId: 'default',
				filter: expect.objectContaining({ plugin: owner }),
			}),
			expect.any(Function),
		)
		expect(range.mock.calls.map(([, input]) => input.fromSeq)).toEqual([
			undefined,
			'2000',
			'4000',
			'6000',
		])
		expect(range.mock.calls[0]?.[1].limit).toBe(10)
		expect(rows(container)).toEqual(
			[102, 103, 104, 105, 4000, 4001, 4002, 4003, 4004, 4005].map((seq) => `event-${seq}`),
		)
		await act(async () =>
			observe({
				type: 'append',
				streamId: 'default',
				epoch: 1,
				fromSeq: '9001',
				nextSeq: '9021',
				lines: Array.from({ length: 20 }, (_, i) => line(9001 + i)),
			}),
		)
		await frames.flush()
		expect(rows(container)).toEqual(Array.from({ length: 10 }, (_, i) => `event-${9011 + i}`))
		await act(async () => root.unmount())
		roots.pop()
		expect(dispose).toHaveBeenCalledOnce()
		await act(async () =>
			observe({
				type: 'append',
				streamId: 'default',
				epoch: 1,
				fromSeq: '9021',
				nextSeq: '9022',
				lines: [line(9021)],
			}),
		)
		expect(frames.pending).toBe(0)
	})
})

describe('LogList virtualization and floating follow tag', () => {
	const sampleLine: RuntimeLogLine = {
		streamId: 'default',
		epoch: 1,
		seq: '1',
		ts: 1000,
		level: 'info',
		category: ['plugin', 'test'],
		msg: 'hello\nworld',
		props: { count: 3 },
		raw: { source: 'test' },
	}
	let host: HTMLDivElement

	beforeEach(() => {
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
		vi.stubGlobal(
			'ResizeObserver',
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		)
		vi.stubGlobal('matchMedia', () => ({
			matches: false,
			addEventListener() {},
			removeEventListener() {},
		}))
		vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800)
		vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(240)
		vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
		vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(240)
		host = document.body.appendChild(document.createElement('div'))
	})

	async function mountList(view: ReactNode) {
		const root = createRoot(host)
		roots.push(root)
		await act(async () => root.render(<MantineProvider env="test">{view}</MantineProvider>))
		return root
	}

	it('renders only the virtual window of a large store and never materializes the buffer', async () => {
		const get = vi.fn((index: number) => ({ ...sampleLine, seq: String(index) }))
		const toArray = vi.fn(() => {
			throw new Error('full buffer scan')
		})
		const store = { get, length: 50000, getVersion: () => 1, subscribe: () => () => {}, toArray }
		await mountList(
			<LogList store={store} onSelect={vi.fn()} follow={false} onFollowChange={vi.fn()} />,
		)
		expect(host.querySelectorAll('button').length).toBeGreaterThan(0)
		expect(host.querySelectorAll('button').length).toBeLessThan(100)
		expect(get.mock.calls.length).toBeLessThan(100)
		expect(toArray).not.toHaveBeenCalled()
	})

	it('shows a floating follow tag with new line count when scrolled away and resumes on click', async () => {
		const makeLine = (seq: number): RuntimeLogLine => ({
			streamId: 'default',
			category: [],
			epoch: 1,
			seq: String(seq),
			ts: 1000 + seq,
			level: 'info',
			msg: `msg-${seq}`,
		})
		const store = createLogStreamStore(200)
		store.append([makeLine(1), makeLine(2)])
		const onFollowChange = vi.fn()
		const root = createRoot(host)
		roots.push(root)

		const renderList = async (follow: boolean) => {
			await act(async () =>
				root.render(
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

describe('log policy cache write ordering', () => {
	const owner: PluginNodeAddress = {
		definition: { entry: { kind: 'package-root', packageName: '@test/logs' }, exportName: 'Logs' },
		variant: 'default',
	}
	const key = managementQueryKeys.loggingPolicy()
	const initial: VersionedPluginLogPolicySnapshot = {
		version: 3,
		revision: 1,
		persistence: 'clean',
		defaultLevel: 'info',
		overrides: [],
	}

	beforeEach(prepareNativeWorkbenchDom)

	async function mountPolicy(logging: unknown, copies = 1) {
		const query = createManagementQueryClient()
		queryClients.push(query)
		query.setQueryData(key, initial)
		const root = createRoot(document.body.appendChild(document.createElement('div')))
		roots.push(root)
		await act(async () =>
			root.render(
				<MantineProvider env="test">
					<RuntimeManagementClientProvider client={{ logging } as RuntimeManagementClient}>
						<QueryClientProvider client={query}>
							{Array.from({ length: copies }, (_, i) => (
								<LogPolicyPopover key={i} owner={owner} />
							))}
						</QueryClientProvider>
					</RuntimeManagementClientProvider>
				</MantineProvider>,
			),
		)
		await act(async () => {
			document
				.querySelectorAll<HTMLButtonElement>('[aria-label="日志策略"]')
				.forEach((button) => button.click())
		})
		return query
	}

	function changeDefault(value: string, index = 0) {
		const select = document.querySelectorAll<HTMLSelectElement>(
			'[aria-label="所有插件默认日志级别"]',
		)[index]!
		select.value = value
		select.dispatchEvent(new Event('change', { bubbles: true }))
	}

	it('fences uncancellable reads started before and during a successful write', async () => {
		const before = Promise.withResolvers<VersionedPluginLogPolicySnapshot>()
		const during = Promise.withResolvers<VersionedPluginLogPolicySnapshot>()
		const write = Promise.withResolvers<{ revision: number; persistence: 'clean' }>()
		const getPolicy = vi
			.fn()
			.mockReturnValueOnce(before.promise)
			.mockReturnValueOnce(during.promise)
		const setDefaultLevel = vi.fn().mockReturnValue(write.promise)
		const query = await mountPolicy({ getPolicy, setDefaultLevel })
		await act(async () => {
			void query.refetchQueries({ queryKey: key })
			await Promise.resolve()
		})
		await act(async () => changeDefault('debug'))
		expect(setDefaultLevel).toHaveBeenCalledWith(1, 'debug')
		await act(async () => {
			void query.refetchQueries({ queryKey: key })
			await Promise.resolve()
		})
		expect(getPolicy).toHaveBeenCalledTimes(2)
		await act(async () => write.resolve({ revision: 2, persistence: 'clean' }))
		await act(async () => {
			before.resolve(initial)
			during.resolve(initial)
			await Promise.resolve()
		})
		expect(query.getQueryData(key)).toMatchObject({ revision: 2, defaultLevel: 'debug' })
	})

	it('serializes two mounted controls so the queued write uses the preceding committed revision', async () => {
		const first = Promise.withResolvers<{ revision: number; persistence: 'clean' }>()
		const setDefaultLevel = vi
			.fn()
			.mockReturnValueOnce(first.promise)
			.mockResolvedValueOnce({ revision: 3, persistence: 'clean' })
		const query = await mountPolicy({ getPolicy: vi.fn(), setDefaultLevel }, 2)
		await act(async () => {
			changeDefault('debug', 0)
			changeDefault('fatal', 1)
		})
		expect(setDefaultLevel.mock.calls).toEqual([[1, 'debug']])
		await act(async () => first.resolve({ revision: 2, persistence: 'clean' }))
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0))
		})
		expect(setDefaultLevel.mock.calls).toEqual([
			[1, 'debug'],
			[2, 'fatal'],
		])
		expect(query.getQueryData(key)).toMatchObject({ revision: 3, defaultLevel: 'fatal' })
	})

	it('reads authority again after a failed write and ignores the pre-failure refresh', async () => {
		const old = Promise.withResolvers<VersionedPluginLogPolicySnapshot>()
		const write = Promise.withResolvers<never>()
		const recovered = { ...initial, revision: 4, defaultLevel: 'warning' as const }
		const getPolicy = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(recovered)
		const query = await mountPolicy({
			getPolicy,
			setDefaultLevel: vi.fn().mockReturnValue(write.promise),
		})
		await act(async () => changeDefault('debug'))
		await act(async () => {
			void query.refetchQueries({ queryKey: key })
			await Promise.resolve()
		})
		await act(async () => write.reject(new Error('revision changed')))
		await act(async () => {
			old.resolve(initial)
			await new Promise((resolve) => setTimeout(resolve, 0))
		})
		expect(getPolicy).toHaveBeenCalledTimes(2)
		expect(query.getQueryData(key)).toEqual(recovered)
		expect(document.body.textContent).toContain('revision changed')
	})
})
