import {
	BasePlugin,
	Plugin,
	definePluginRef,
	defineServiceRef,
	type CoreFacilitiesConfig,
} from '@pluxel/core'
import { Passthrough } from '@pluxel/core/fs'
import { createStore, type Store } from '@pluxel/core/store'
import { createServiceInternalTestHarness } from '@pluxel/services/internal/test'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { workbench, type Workbench } from '@pluxel/workbench'
import { openWorkbenchEntry, readWorkbenchLayout } from '@pluxel/workbench/client'
import { WorkbenchHost } from '@pluxel/workbench/server'
import { newMessagePortRpcSession, RpcTarget } from 'capnweb'
import * as nativeFs from 'node:fs'
import { readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { WorkbenchInternalSessionApi } from '../src/workbench/client-protocol'
import {
	readWorkbenchOpenedViewHandle,
	workbenchOpenedViewSignal,
} from '../src/workbench/opened-entry'

interface ViewState {
	items: { name: string }[]
	count: number
}

interface Commands extends RpcTarget {
	increment(): void
}

const WorkbenchRef = defineServiceRef<Workbench>()
const StatefulRef = definePluginRef<StatefulPlugin>()
const renderer = './fixtures/settings.tsx'
const Views = workbench.define({
	owner: StatefulRef,
	moduleUrl: import.meta.url,
	entries: {
		status: workbench.stateView<ViewState>({
			renderer,
			placement: { kind: 'tab', label: 'Status' },
		}),
		commands: workbench.stateView<ViewState, Commands>({
			renderer,
			placement: { kind: 'tab', label: 'Commands' },
		}),
	},
})

class CommandAddress extends RpcTarget implements Commands {
	constructor(private readonly owner: StatefulPlugin) {
		super()
	}
	increment() {
		this.owner.increment()
	}
}

@Plugin()
class StatefulPlugin extends BasePlugin {
	state!: Store<ViewState>
	project = vi.fn((): ViewState => this.state.get())

	increment() {
		this.state.setState((previous) => ({ ...previous, count: previous.count + 1 }))
	}

	protected override async init() {
		this.state = await this.ctx.state.open<ViewState>({ items: [{ name: 'first' }], count: 0 })
		this.ctx.service(WorkbenchRef)?.publish(Views, {
			status: () => ({ store: createStore(this.project) }),
			commands: () => ({ api: new CommandAddress(this), store: this.state }),
		})
	}
}

async function start(coreConfig?: CoreFacilitiesConfig) {
	const host = await createServiceInternalTestHarness({ workbench: true, coreConfig })
	host.add(StatefulPlugin)
	host.start(StatefulPlugin)
	await host.commit()
	const owner = host.require(StatefulPlugin)
	const target = StatefulPlugin.nodeAddress()
	const server = host.ctx
		.service(WorkbenchHost)
		.createSession({ provider: 'local', subject: 'test' }, () => {})
	const { port1, port2 } = new MessageChannel()
	const sender = newMessagePortRpcSession(port1, server.target)
	const remote = newMessagePortRpcSession<WorkbenchInternalSessionApi>(port2)
	return {
		host,
		owner,
		target,
		remote,
		async [Symbol.asyncDispose]() {
			remote[Symbol.dispose]()
			sender[Symbol.dispose]()
			port1.close()
			port2.close()
			server.dispose()
			await host[Symbol.asyncDispose]()
		},
	}
}

it.each(['entry', 'owner'] as const)(
	'buffers state and applies single-flight backpressure until %s closes',
	async (boundary) => {
		await using running = await start()
		const { host, owner, target, remote } = running
		const layout = await readWorkbenchLayout(remote, { target })
		const entry = layout.entries.find(({ descriptor }) => descriptor.key === 'status')!
		using opened = await remote.openEntry({
			target,
			layoutRevision: layout.revision,
			descriptor: entry.descriptor,
		})
		if (opened.ok === false || opened.value.kind !== 'local' || !opened.value.state)
			throw new Error('Expected a state View')
		expect(opened.value.api).toBeUndefined()
		const { initial, revision: initialRevision, bridge } = opened.value.state
		expect({ initial, revision: initialRevision }).toEqual({
			initial: { items: [{ name: 'first' }], count: 0 },
			revision: 0,
		})
		owner.increment()
		owner.increment()

		const enter = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const received: Array<[number, unknown]> = []
		const dispose = vi.fn()
		const observer = Object.assign(
			async (revision: number, state: unknown) => {
				received.push([revision, state])
				if (received.length === 1) {
					enter.resolve()
					await release.promise
				}
			},
			{ [Symbol.dispose]: dispose },
		)
		using attachment = bridge.attach(observer)
		const settled = Promise.resolve(attachment)
		try {
			await enter.promise
			owner.increment()
			owner.increment()
			owner.increment()
			expect(received.map(([revision]) => revision)).toEqual([2])
			release.resolve()
			await expect.poll(() => received.map(([revision]) => revision)).toEqual([2, 5])
			expect(received[1]?.[1]).toEqual({ items: [{ name: 'first' }], count: 5 })

			if (boundary === 'entry') opened[Symbol.dispose]()
			else {
				host.stop(StatefulPlugin)
				await host.commit()
			}
			await settled.catch(() => {})
			await expect.poll(() => dispose.mock.calls.length).toBe(1)
			const projected = owner.project.mock.calls.length
			owner.increment()
			expect(owner.project).toHaveBeenCalledTimes(projected)
		} finally {
			release.resolve()
		}
	},
)

it('mirrors native state through the client and accepts writes through the typed command', async () => {
	await using running = await start()
	const { owner, target, remote } = running
	const layout = await readWorkbenchLayout(remote, { target })
	const entry = layout.entries.find(({ descriptor }) => descriptor.key === 'commands')!
	const opened = await openWorkbenchEntry(remote, entry, { layoutRevision: layout.revision })
	if (opened.ok === false || opened.handle.kind === 'content') throw new Error('Expected a View')
	using handle = opened.handle
	const value = readWorkbenchOpenedViewHandle(handle)
	if (value.kind !== 'local' || !value.store || !value.api)
		throw new Error('Expected a command and Store')
	expect(value.store.state).toEqual({ items: [{ name: 'first' }], count: 0 })
	expect('setState' in value.store).toBe(false)
	const first = value.store.state as unknown as ViewState
	expect(Object.isFrozen(first.items[0])).toBe(true)
	await (value.api as import('capnweb').RpcStub<Commands>).increment()
	await expect.poll(() => value.store!.state).toEqual({ items: [{ name: 'first' }], count: 1 })
	expect((value.store.state as unknown as ViewState).items).toBe(first.items)

	handle[Symbol.dispose]()
	expect(workbenchOpenedViewSignal(handle).aborted).toBe(true)
	owner.increment()
	expect((value.store.state as unknown as ViewState).count).toBe(1)
})

it('updates a connected derived View when an external snapshot replaces the managed Store', async () => {
	await using disk = await createDiskFixture()
	await using running = await start({
		zenfs: { mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix: disk.path } } },
	})
	const { owner, target, remote } = running
	await owner.ctx.state.flush()
	const directory = join(disk.path, 'services', 'state', 'nodes')
	const [key] = await readdir(directory)
	if (!key) throw new Error('Expected a persisted state document')
	const file = join(directory, key)
	const layout = await readWorkbenchLayout(remote, { target })
	const entry = layout.entries.find(({ descriptor }) => descriptor.key === 'status')!
	const opened = await openWorkbenchEntry(remote, entry, { layoutRevision: layout.revision })
	if (opened.ok === false || opened.handle.kind === 'content') throw new Error('Expected a View')
	using handle = opened.handle
	const value = readWorkbenchOpenedViewHandle(handle)
	if (value.kind !== 'local' || !value.store) throw new Error('Expected a Store')
	const state = { items: [{ name: 'first' }], count: 3 }
	const external = JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), state })
	await writeFile(`${file}.next`, external)
	await rename(`${file}.next`, file)
	await expect.poll(() => value.store!.state).toEqual(state)
	await owner.ctx.state.flush()
	expect(await readFile(file, 'utf8')).toBe(external)
})

it('rejects a thrown projection or over-budget initial frame and closes on non-portable updates', async () => {
	await using running = await start()
	const { owner, target, remote } = running
	const layout = await readWorkbenchLayout(remote, { target })
	const entry = layout.entries.find(({ descriptor }) => descriptor.key === 'status')!
	const options = { layoutRevision: layout.revision }
	owner.project.mockImplementationOnce(() => {
		throw new Error('projection failed')
	})
	await expect(openWorkbenchEntry(remote, entry, options)).resolves.toMatchObject({
		ok: false,
		code: 'factory_failed',
	})
	owner.project.mockImplementationOnce(() => ({
		items: [{ name: 'x'.repeat(1_000_001) }],
		count: 0,
	}))
	await expect(openWorkbenchEntry(remote, entry, options)).resolves.toMatchObject({
		ok: false,
		code: 'factory_failed',
	})

	owner.project.mockImplementation(() => {
		const state = owner.state.get()
		return state.count === 0 ? state : { items: [{ name: undefined }], count: state.count }
	})
	const opened = await openWorkbenchEntry(remote, entry, options)
	if (opened.ok === false || opened.handle.kind === 'content') throw new Error('Expected a View')
	using handle = opened.handle
	owner.increment()
	await expect.poll(() => workbenchOpenedViewSignal(handle).aborted).toBe(true)
})
