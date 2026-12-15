// @vitest-environment jsdom

import type { PluginNodeAddress } from '@pluxel/core'
import type { RuntimeUpdateSnapshot } from '@pluxel/host'
import type {
	LogRangeOk,
	LogStreamMeta,
	RuntimeLogEvent,
	RuntimeLogLine,
	RuntimeManagementClient,
} from '@pluxel/services/management/client'
import { QueryClientProvider } from '@tanstack/react-query'
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from '@tanstack/react-router'
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLogStream, type LogStreamState } from '../../src/app/log_viewer/useLogStream'
import { createManagementQueryClient, managementQueryKeys } from '../../src/app/managementQuery'
import { RouterLinkAdapter } from '../../src/app/router/RouterLinkAdapter'
import { RuntimeUpdatesProvider, useRuntimeUpdates } from '../../src/app/runtimeUpdates'
import { WorkbenchNavigationProvider } from '../../src/app/workbench/context'
import { RuntimeManagementClientProvider } from '../../src/runtime'
import { installAnimationFrames } from '../logging/animation-frames'

const roots: Root[] = []

afterEach(async () => {
	await act(async () => {
		for (const root of roots.splice(0)) root.unmount()
	})
	document.body.replaceChildren()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

describe('independent log stream reader', () => {
	const owner: PluginNodeAddress = {
		definition: { entry: { kind: 'package-root', packageName: '@test/logs' }, exportName: 'Logs' },
		variant: 'fork',
		forkId: 'east',
	}
	const meta: LogStreamMeta = {
		streamId: 'default',
		bootId: 'test',
		epoch: 1,
		headSeq: '1',
		tailSeq: '9000',
		nextSeq: '9001',
		count: 9000,
		retention: { windowLines: 10000 },
	}
	let frames: ReturnType<typeof installAnimationFrames>

	beforeEach(() => {
		vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
		frames = installAnimationFrames()
	})

	function line(seq: number, epoch = 1): RuntimeLogLine {
		return {
			streamId: 'default',
			epoch,
			seq: String(seq),
			ts: 1,
			level: 'info',
			category: ['test'],
			msg: `event-${epoch}-${seq}`,
			plugin: owner,
		}
	}
	function page(lines: RuntimeLogLine[], nextSeq = '9001', epoch = 1): LogRangeOk {
		return { ok: true, streamId: 'default', epoch, fromSeq: '1', nextSeq, lines }
	}
	function append(lines: RuntimeLogLine[]): RuntimeLogEvent {
		return {
			type: 'append',
			streamId: 'default',
			epoch: lines[0]?.epoch ?? 1,
			fromSeq: lines[0]?.seq ?? '1',
			nextSeq: String(Number(lines.at(-1)?.seq ?? 0) + 1),
			lines,
		}
	}
	function backend() {
		const observers: Array<(event: RuntimeLogEvent) => void> = []
		const releases: Array<ReturnType<typeof vi.fn>> = []
		const logs = {
			follow: vi.fn(
				async (_input: unknown, observe: (event: RuntimeLogEvent) => void): Promise<Disposable> => {
					observers.push(observe)
					const release = vi.fn()
					releases.push(release)
					return { [Symbol.dispose]: release }
				},
			),
			meta: vi.fn(async (): Promise<LogStreamMeta> => meta),
			range: vi.fn(
				async (
					_streamId: string,
					_query: Parameters<RuntimeManagementClient['logs']['range']>[1],
				): Promise<LogRangeOk> => page([]),
			),
		}
		return { logs, observers, releases, client: { logs } as unknown as RuntimeManagementClient }
	}
	async function mountStream(
		client: RuntimeManagementClient,
		options: { capacity?: number; historyLimit?: number } = {},
	) {
		let state!: LogStreamState
		function Probe() {
			state = useLogStream({
				streamId: 'default',
				filter: { plugin: owner },
				capacity: options.capacity ?? 10,
				historyLimit: options.historyLimit ?? 10,
			})
			return null
		}
		const root = createRoot(document.body.appendChild(document.createElement('div')))
		roots.push(root)
		await act(async () =>
			root.render(
				<RuntimeManagementClientProvider client={client}>
					<Probe />
				</RuntimeManagementClientProvider>,
			),
		)
		return { root, state: () => state }
	}

	it('preserves subscriptions for equivalent owner addresses and replaces them when the owner changes', async () => {
		const api = backend()
		function Probe({ plugin }: { plugin: PluginNodeAddress }) {
			useLogStream({ streamId: 'default', filter: { plugin }, capacity: 10, historyLimit: 10 })
			return null
		}
		const root = createRoot(document.body.appendChild(document.createElement('div')))
		roots.push(root)
		const render = async (plugin: PluginNodeAddress) => {
			await act(async () =>
				root.render(
					<RuntimeManagementClientProvider client={api.client}>
						<Probe plugin={plugin} />
					</RuntimeManagementClientProvider>,
				),
			)
		}
		await render(owner)
		await render({
			...owner,
			definition: { ...owner.definition, entry: { ...owner.definition.entry } },
		})
		expect(api.logs.follow).toHaveBeenCalledTimes(1)
		expect(api.releases[0]).not.toHaveBeenCalled()
		await render({ definition: owner.definition, variant: 'fork', forkId: 'west' })
		expect(api.logs.follow).toHaveBeenCalledTimes(2)
		expect(api.releases[0]).toHaveBeenCalledOnce()
	})

	it('subscribes first and continues a filtered tail query through empty pages', async () => {
		const api = backend()
		api.logs.range
			.mockResolvedValueOnce(page([line(7), line(8)], '2000'))
			.mockResolvedValueOnce(page([], '4000'))
			.mockResolvedValueOnce(
				page(
					Array.from({ length: 8 }, (_, i) => line(4000 + i)),
					'6000',
				),
			)
			.mockResolvedValueOnce(page([]))
		const view = await mountStream(api.client)
		await frames.flush()
		expect(api.logs.follow.mock.invocationCallOrder[0]).toBeLessThan(
			api.logs.meta.mock.invocationCallOrder[0]!,
		)
		expect(api.logs.range).toHaveBeenNthCalledWith(
			1,
			'default',
			expect.objectContaining({ limit: 10, filter: { plugin: owner } }),
		)
		expect(api.logs.range.mock.calls[0]?.[1]).not.toHaveProperty('fromSeq')
		expect(api.logs.range).toHaveBeenNthCalledWith(
			2,
			'default',
			expect.objectContaining({ fromSeq: '2000', filter: { plugin: owner } }),
		)
		expect(
			view
				.state()
				.store.toArray()
				.map((row) => row.seq),
		).toEqual(['7', '8', ...Array.from({ length: 8 }, (_, i) => String(4000 + i))])
		expect(api.logs.range.mock.calls.map(([, query]) => query.fromSeq)).toEqual([
			undefined,
			'2000',
			'4000',
			'6000',
		])
		expect(view.state().status).toBe('live')
		await act(async () =>
			api.observers[0]!(append(Array.from({ length: 20 }, (_, i) => line(9001 + i)))),
		)
		await frames.flush()
		expect(
			view
				.state()
				.store.toArray()
				.map((row) => row.seq),
		).toEqual(Array.from({ length: 10 }, (_, i) => String(9011 + i)))
		await act(async () => view.root.unmount())
		roots.pop()
		expect(api.releases[0]).toHaveBeenCalledOnce()
		await act(async () => api.observers[0]!(append([line(9021)])))
		expect(frames.pending).toBe(0)
	})

	it('merges late gap history in order, deduplicates and bounds RAF pending rows', async () => {
		const api = backend()
		api.logs.range.mockResolvedValueOnce(page([line(1), line(3)]))
		const view = await mountStream(api.client, { capacity: 4, historyLimit: 4 })
		await frames.flush()
		const gap = Promise.withResolvers<LogRangeOk>()
		api.logs.range.mockReturnValueOnce(gap.promise)
		await act(async () => {
			api.observers[0]!({
				type: 'gap',
				streamId: 'default',
				epoch: 1,
				missingFrom: '2',
				missingTo: '2',
			})
			api.observers[0]!(append([line(4), line(5), line(5)]))
		})
		await act(async () => gap.resolve(page([line(2)], '3')))
		await frames.flush()
		expect(
			view
				.state()
				.store.toArray()
				.map((row) => row.seq),
		).toEqual(['2', '3', '4', '5'])
		await act(async () => {
			for (let seq = 6; seq <= 100; seq++) api.observers[0]!(append([line(seq)]))
		})
		expect(frames.pending).toBe(1)
		await frames.flush()
		expect(
			view
				.state()
				.store.toArray()
				.map((row) => row.seq),
		).toEqual(['97', '98', '99', '100'])
	})

	it.each(['resolve', 'reject'] as const)(
		'ignores old epoch history that %ss after reset',
		async (outcome) => {
			const api = backend()
			const old = Promise.withResolvers<LogRangeOk>()
			api.logs.range.mockReturnValueOnce(old.promise)
			const view = await mountStream(api.client)
			await act(async () => {
				api.observers[0]!({
					...meta,
					type: 'reset',
					epoch: 2,
					headSeq: '1',
					tailSeq: '0',
					nextSeq: '1',
					count: 0,
				})
				api.observers[0]!(append([line(1, 2)]))
			})
			await act(async () => {
				if (outcome === 'resolve') old.resolve(page([line(9000)]))
				else old.reject(new Error('old epoch closed'))
			})
			await frames.flush()
			expect(
				view
					.state()
					.store.toArray()
					.map((row) => [row.epoch, row.seq]),
			).toEqual([[2, '1']])
			expect(view.state().meta?.epoch).toBe(2)
			expect(view.state().status).toBe('live')
		},
	)

	it.each(['resolve', 'reject'] as const)(
		'isolates old boot reads that %s when a new boot reuses the epoch',
		async (outcome) => {
			const api = backend()
			const old = Promise.withResolvers<LogRangeOk>()
			api.logs.range.mockReturnValueOnce(old.promise)
			const view = await mountStream(api.client)
			await act(async () => {
				api.observers[0]!({
					...meta,
					type: 'reset',
					bootId: 'new-boot',
					headSeq: '1',
					tailSeq: '0',
					nextSeq: '1',
					count: 0,
				})
				api.observers[0]!(append([line(1)]))
			})
			await act(async () => {
				if (outcome === 'resolve') old.resolve(page([line(9000)]))
				else old.reject(new Error('old boot disconnected'))
			})
			await frames.flush()
			expect(
				view
					.state()
					.store.toArray()
					.map((row) => row.seq),
			).toEqual(['1'])
			expect(view.state().meta?.bootId).toBe('new-boot')
			expect(view.state().status).toBe('live')
		},
	)

	it('clear does not restore an in-flight historical read, and retry creates a new subscription', async () => {
		const api = backend()
		const history = Promise.withResolvers<LogRangeOk>()
		api.logs.range.mockReturnValueOnce(history.promise)
		const view = await mountStream(api.client)
		await act(async () => view.state().clear())
		await act(async () => history.resolve(page([line(1), line(2)])))
		await frames.flush()
		expect(view.state().store.length).toBe(0)
		await act(async () => api.observers[0]!(append([line(9001)])))
		await frames.flush()
		expect(view.state().store.get(0)?.seq).toBe('9001')
		await act(async () => view.state().retry())
		expect(api.releases[0]).toHaveBeenCalledOnce()
		expect(api.logs.follow).toHaveBeenCalledTimes(2)
		await act(async () => api.observers[0]!(append([line(9002)])))
		await frames.flush()
		expect(view.state().store.length).toBe(0)
	})

	it('disposes a subscription resolving after unmount and never starts a historical read', async () => {
		const api = backend()
		const follow = Promise.withResolvers<Disposable>()
		const release = vi.fn()
		api.logs.follow.mockReturnValueOnce(follow.promise)
		const view = await mountStream(api.client)
		await act(async () => view.root.unmount())
		roots.pop()
		await act(async () => follow.resolve({ [Symbol.dispose]: release }))
		expect(release).toHaveBeenCalledOnce()
		expect(api.logs.meta).not.toHaveBeenCalled()
		expect(api.logs.range).not.toHaveBeenCalled()
	})

	it('ignores an old request rejection after retry has created a new reader generation', async () => {
		const api = backend()
		const old = Promise.withResolvers<LogRangeOk>()
		api.logs.range.mockReturnValueOnce(old.promise).mockResolvedValueOnce(page([line(9000)]))
		const view = await mountStream(api.client)
		await act(async () => view.state().retry())
		await frames.flush()
		await act(async () => old.reject(new Error('old request rejected')))
		expect(view.state().status).toBe('live')
		expect(view.state().error).toBeNull()
		expect(view.state().store.get(0)?.seq).toBe('9000')
	})

	it('recovers a bootstrap buffer overflow with a fresh bounded snapshot', async () => {
		const api = backend()
		const first = Promise.withResolvers<LogRangeOk>()
		api.logs.range
			.mockReturnValueOnce(first.promise)
			.mockResolvedValueOnce(page(Array.from({ length: 20 }, (_, i) => line(8981 + i))))
		const view = await mountStream(api.client)
		await act(async () =>
			api.observers[0]!(append(Array.from({ length: 3000 }, (_, i) => line(6001 + i)))),
		)
		await act(async () => first.resolve(page([line(1)])))
		await frames.flush()
		expect(api.logs.meta).toHaveBeenCalledTimes(2)
		expect(view.state().status).toBe('live')
		expect(
			view
				.state()
				.store.toArray()
				.map((row) => row.seq),
		).toEqual(Array.from({ length: 10 }, (_, i) => String(8991 + i)))
	})

	it('isolates independent readers and surfaces failure until an explicit retry', async () => {
		const api = backend()
		api.logs.range.mockRejectedValueOnce(new Error('read failed'))
		const first = await mountStream(api.client)
		const second = await mountStream(api.client)
		expect(first.state().status).toBe('error')
		expect(first.state().error).toBe('read failed')
		expect(api.releases[0]).toHaveBeenCalledOnce()
		await act(async () => api.observers[1]!(append([line(9001)])))
		await frames.flush()
		expect(second.state().store.length).toBe(1)
		expect(first.state().store.length).toBe(0)
		await act(async () => first.state().retry())
		expect(first.state().status).toBe('live')
		expect(api.logs.follow).toHaveBeenCalledTimes(3)
	})
})

describe('runtime update feed', () => {
	beforeEach(() => {
		vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
	})

	function attempt(
		sequence: number,
		state: 'updating',
	): Extract<RuntimeUpdateSnapshot, { state: 'updating' }>
	function attempt(
		sequence: number,
		state: 'settled',
	): Extract<RuntimeUpdateSnapshot, { state: 'settled'; outcome: 'retained-previous' }>
	function attempt(sequence: number, state: 'updating' | 'settled'): RuntimeUpdateSnapshot {
		const common = {
			sequence,
			phase: 'evaluate' as const,
			durationMs: 10,
			trigger: 'new-helper.ts',
		}
		if (state === 'updating') return { ...common, state, outcome: null, error: null }
		return {
			...common,
			state,
			outcome: 'retained-previous',
			error: {
				message: 'candidate failed',
				file: 'new-helper.ts',
				importChain: ['plugin.ts', 'new-helper.ts'],
			},
		}
	}

	it('shows failed candidate attempts independently of catalog entries and invalidates stale plugin diagnostics', async () => {
		let notify!: (snapshot: RuntimeUpdateSnapshot | null) => void
		const dispose = vi.fn()
		const client = {
			updates: {
				follow: vi.fn(async (observer: typeof notify) => {
					notify = observer
					observer(null)
					return { [Symbol.dispose]: dispose }
				}),
			},
		} as unknown as RuntimeManagementClient
		const queries = createManagementQueryClient()
		queries.setQueryData(managementQueryKeys.pluginOverview(), { plugins: [] })
		queries.setQueryData(managementQueryKeys.pluginDependencyGraph(), { nodes: [] })
		let observed: ReturnType<typeof useRuntimeUpdates> | undefined
		function Probe() {
			observed = useRuntimeUpdates()
			return null
		}
		const root = createRoot(document.body.appendChild(document.createElement('div')))
		roots.push(root)
		await act(async () => {
			root.render(
				<RuntimeManagementClientProvider client={client}>
					<QueryClientProvider client={queries}>
						<RuntimeUpdatesProvider>
							<Probe />
						</RuntimeUpdatesProvider>
					</QueryClientProvider>
				</RuntimeManagementClientProvider>,
			)
		})
		expect(observed?.ready).toBe(true)
		await act(async () => {
			notify(attempt(1, 'updating'))
		})
		expect(observed?.snapshot?.state).toBe('updating')
		expect(queries.getQueryState(managementQueryKeys.pluginOverview())?.isInvalidated).toBe(false)
		await act(async () => {
			notify(attempt(1, 'settled'))
		})
		expect(observed?.snapshot?.error?.file).toBe('new-helper.ts')
		expect(queries.getQueryState(managementQueryKeys.pluginOverview())?.isInvalidated).toBe(true)
		expect(queries.getQueryState(managementQueryKeys.pluginDependencyGraph())?.isInvalidated).toBe(
			true,
		)
		await act(async () => {
			notify(attempt(0, 'settled'))
			notify(attempt(1, 'updating'))
		})
		expect(observed?.snapshot?.state).toBe('settled')
		expect(observed?.snapshot?.sequence).toBe(1)
		await act(async () => {
			notify({
				...attempt(1, 'settled'),
				error: { message: 'additional commit diagnostic', file: null, importChain: [] },
			})
		})
		expect(observed?.snapshot?.error?.message).toBe('additional commit diagnostic')
		await act(async () => {
			root.unmount()
		})
		roots.pop()
		expect(dispose).toHaveBeenCalledOnce()
	})

	it('disposes a subscription whose setup completes after the document session unmounts', async () => {
		let finish!: (handle: Disposable) => void
		const pending = new Promise<Disposable>((resolve) => {
			finish = resolve
		})
		const client = { updates: { follow: () => pending } } as unknown as RuntimeManagementClient
		const root = createRoot(document.body.appendChild(document.createElement('div')))
		await act(async () => {
			root.render(
				<RuntimeManagementClientProvider client={client}>
					<QueryClientProvider client={createManagementQueryClient()}>
						<RuntimeUpdatesProvider>{null}</RuntimeUpdatesProvider>
					</QueryClientProvider>
				</RuntimeManagementClientProvider>,
			)
		})
		await act(async () => {
			root.unmount()
		})
		const dispose = vi.fn()
		await act(async () => {
			finish({ [Symbol.dispose]: dispose })
		})
		expect(dispose).toHaveBeenCalledOnce()
	})
})

describe('router link adapter', () => {
	beforeEach(() => {
		vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
		vi.stubGlobal('scrollTo', vi.fn())
	})

	async function mountLink(
		props: Omit<ComponentProps<typeof RouterLinkAdapter>, 'children'>,
		basepath = '/',
	) {
		const navigation = { navigate: vi.fn(), openTab: vi.fn() }
		const route = createRootRoute({
			component: () => (
				<WorkbenchNavigationProvider value={navigation}>
					<RouterLinkAdapter {...props}>目的地</RouterLinkAdapter>
				</WorkbenchNavigationProvider>
			),
		})
		const catchAll = createRoute({ getParentRoute: () => route, path: '$', component: () => null })
		const router = createRouter({
			routeTree: route.addChildren([catchAll]),
			basepath,
			history: createMemoryHistory({
				initialEntries: [`${basepath === '/' ? '' : basepath}/plugins`],
			}),
		})
		const container = document.body.appendChild(document.createElement('div'))
		const root = createRoot(container)
		roots.push(root)
		await act(async () => {
			root.render(<RouterProvider router={router} />)
			await router.load()
		})
		return { link: container.querySelector('a')!, navigate: navigation.navigate }
	}

	async function clickLink(link: HTMLAnchorElement, options: MouseEventInit = {}) {
		let intercepted: boolean | undefined
		document.body.addEventListener(
			'click',
			(event) => {
				intercepted = event.defaultPrevented
				event.preventDefault()
			},
			{ once: true },
		)
		await act(async () => {
			link.dispatchEvent(
				new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...options }),
			)
		})
		return intercepted
	}

	it.each(['/', '/__pluxel/workbench'])(
		'keeps public hrefs and workspace-local navigation distinct under %s',
		async (basepath) => {
			const { link, navigate } = await mountLink({ to: '/security' }, basepath)
			expect(link.getAttribute('href')).toBe(`${basepath === '/' ? '' : basepath}/security`)
			expect(await clickLink(link)).toBe(true)
			expect(navigate).toHaveBeenCalledWith('/security')
		},
	)

	it('delegates same-document links so the workspace can focus an inactive editor', async () => {
		const { link, navigate } = await mountLink({ to: '/logs' })
		expect(await clickLink(link)).toBe(true)
		expect(navigate).toHaveBeenCalledWith('/logs')
	})

	it.each(['https://example.com/docs', '//example.com/docs', 'mailto:help@example.com', '#guide'])(
		'preserves the native href and click for %s',
		async (to) => {
			const { link, navigate } = await mountLink({ to }, '/__pluxel/workbench')
			expect(link.getAttribute('href')).toBe(to)
			expect(await clickLink(link)).toBe(false)
			expect(navigate).not.toHaveBeenCalled()
		},
	)

	it.each([{ download: '' }, { target: '_blank' }])(
		'leaves browser-managed link attributes intact: %j',
		async (props) => {
			const { link, navigate } = await mountLink({ to: '/logs', ...props })
			expect(await clickLink(link)).toBe(false)
			expect(navigate).not.toHaveBeenCalled()
		},
	)

	it.each([
		{ ctrlKey: true },
		{ metaKey: true },
		{ shiftKey: true },
		{ altKey: true },
		{ button: 1 },
	])('preserves modified clicks: %j', async (options) => {
		const { link, navigate } = await mountLink({ to: '/logs' })
		expect(await clickLink(link, options)).toBe(false)
		expect(navigate).not.toHaveBeenCalled()
	})

	it('honors cancellation by the caller', async () => {
		const { link, navigate } = await mountLink({
			to: '/logs',
			onClick: (event) => event.preventDefault(),
		})
		expect(await clickLink(link)).toBe(true)
		expect(navigate).not.toHaveBeenCalled()
	})
})
