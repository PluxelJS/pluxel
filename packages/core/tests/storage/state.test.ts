import * as nativeFs from 'node:fs'
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { join } from 'node:path'
import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
import { createCoreTestHost, getCoreTestHostContext } from '../../src/internal-test'
import { batch, createStore, Store } from '@pluxel/core/store'
import * as v from 'valibot'
import { describe, expect, it, vi } from 'vitest'
import { InMemory, Passthrough } from '../../src/fs'
import { requireHostDocuments, requireStateHost } from '../../src/internal/storage'
import { pluginNodePhysicalKey } from '../../src/internal/plugin-address'
import { assertDocumentBudget } from '../../src/storage/documents'
import { StateCodec } from '../../src/state/codec'

interface OwnerState {
	seed?: string
	items?: { value: number }[]
	candidate?: boolean
	title?: string
	progress?: number
}

class StatePart extends PluginPart<StateOwner> {
	open() {
		return this.ctx.state.open<OwnerState>({})
	}
	files() {
		return this.ctx.fs()
	}
}
const StateConfig = v.object({
	fail: v.optional(v.boolean(), false),
	flushInInit: v.optional(v.boolean(), false),
})
@Plugin({ forkable: true })
class StateOwner extends BasePlugin {
	private readonly config = this.configs.use(StateConfig)
	readonly state = this.ctx.state
	readonly part = this.parts.use(StatePart)
	store!: Store<OwnerState>
	async handles() {
		return {
			state: this.ctx.state,
			directory: await this.ctx.fs(),
			node: this.ctx.pluginInfo.nodeAddress,
			caller: this.ctx.caller?.pluginInfo?.nodeAddress,
		}
	}
	protected override async init(): Promise<void> {
		this.store = await this.state.open<OwnerState>({ seed: 'first' })
		if (this.config.flushInInit) await this.state.flush()
		if (this.config.fail) throw new Error('init rejected')
	}
}

@Plugin()
class StateCaller extends BasePlugin {
	constructor(readonly provider: StateOwner) {
		super()
	}
}

@Plugin()
class UnusedOwner extends BasePlugin {}

const Schema = v.object({ title: v.optional(v.string(), 'default title') })

@Plugin()
class SchemaOwner extends BasePlugin {
	protected override async init(): Promise<void> {
		await this.ctx.state.open({}, { schema: Schema })
	}
}

const nodeFile = (prefix: string) =>
	join(prefix, 'services/state/nodes', `${pluginNodePhysicalKey(StateOwner.nodeAddress())}.json`)
const storage = (prefix: string) => ({
	mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } },
})

describe('Core-managed native Store', () => {
	it('keeps fixed capabilities on the provider generation through Parts, forks and dependency calls', async () => {
		await using host = createCoreTestHost()
		const east = StateOwner.nodeAddress('east-owner')
		await host.commit((change) => {
			change.add([StateOwner.nodeAddress(), east, StateCaller.nodeAddress()])
			change.dependencies.setOverride({
				consumer: StateCaller.nodeAddress(),
				requirement: StateOwner,
				provider: east,
			})
		})
		const provider = host.require(east)
		const caller = host.require(StateCaller.nodeAddress())
		const direct = await provider.handles()
		const forwarded = await caller.provider.handles()
		expect(forwarded.state).toBe(direct.state)
		expect(forwarded.directory).toBe(direct.directory)
		expect(forwarded.node).toEqual(provider.ctx.pluginInfo.nodeAddress)
		expect(forwarded.caller).toEqual(caller.ctx.pluginInfo.nodeAddress)
		expect(await provider.part.files()).toBe(direct.directory)
		expect(await provider.part.open()).toBe(provider.store)
		expect(direct.state).not.toBe(host.require(StateOwner.nodeAddress()).state)
		const defaultHandles = await host.require(StateOwner.nodeAddress()).handles()
		expect(direct.directory).not.toBe(defaultHandles.directory)
	})

	it('returns a native Store, shares restores with Parts and isolates forks', async () => {
		await using disk = await createDiskFixture()
		const east = StateOwner.nodeAddress('east')
		await using host = createCoreTestHost({ zenfs: storage(disk.path) })
		const owner = await host.add(StateOwner.nodeAddress())
		expect(owner.store).toBeInstanceOf(Store)
		expect('flush' in owner.store).toBe(false)
		expect(await owner.part.open()).toBe(owner.store)
		const opened = await Promise.all([owner.state.open({}), owner.state.open({})])
		expect(opened).toEqual([owner.store, owner.store])
		const projection = createStore(() => owner.store.state.items?.[0]?.value)
		const observed: unknown[] = []
		const subscription = projection.subscribe((value) => observed.push(value))
		try {
			owner.store.setState((previous) => ({ ...previous, items: [{ value: 4 }] }))
			expect(projection.get()).toBe(4)
			expect(observed).toEqual([4])
		} finally {
			subscription.unsubscribe()
		}
		await owner.state.flush()
		await host.add(east)
		expect(host.require(east).store.state.items).toBeUndefined()
		await host.restart(StateOwner.nodeAddress())
		expect(host.require(StateOwner.nodeAddress()).store.get().items?.[0]?.value).toBe(4)
		await expect(owner.state.flush()).rejects.toThrow(Error)
		owner.store.setState((previous) => ({ ...previous, title: 'must not persist' }))
		await host.require(StateOwner.nodeAddress()).state.flush()
		expect(await readFile(nodeFile(disk.path), 'utf8')).not.toContain('must not persist')
	})

	it.each([{}, [], null, 0, false, { nested: [{ title: '你好😀' }] }].map((value) => ({ value })))(
		'restores the complete JSON value $value across Hosts',
		async ({ value }) => {
			await using disk = await createDiskFixture()
			{
				await using host = createCoreTestHost({ zenfs: storage(disk.path) })
				const { ctx } = await host.add(UnusedOwner.nodeAddress())
				const store = await ctx.state.open<unknown>({ seed: true })
				store.setState(() => value)
			}
			{
				await using host = createCoreTestHost({ zenfs: storage(disk.path) })
				const { ctx } = await host.add(UnusedOwner.nodeAddress())
				const store = await ctx.state.open<unknown>({ other: true })
				expect(store.state).toEqual(value)
			}
		},
	)

	it('does not autosave a failed init; explicit init flush commits without waiting for publication', async () => {
		await using disk = await createDiskFixture()
		const prefix = disk.path
		{
			await using host = await createCoreTestHost({ zenfs: storage(prefix) })
			await host.commitExpectFail((change) =>
				change.add(StateOwner.nodeAddress(), { initialConfig: { fail: true } }),
			)
			await expect(stat(nodeFile(prefix))).rejects.toMatchObject({ code: 'ENOENT' })
		}
		{
			await using host = await createCoreTestHost({ zenfs: storage(prefix) })
			await host.commitExpectFail((change) =>
				change.add(StateOwner.nodeAddress(), { initialConfig: { fail: true, flushInInit: true } }),
			)
			expect(JSON.parse(await readFile(nodeFile(prefix), 'utf8')).state).toEqual({ seed: 'first' })
		}
	})

	it('refuses corrupt, future and wrong-owner snapshots without overwriting them', async () => {
		await using disk = await createDiskFixture()
		const prefix = disk.path
		await mkdir(join(prefix, 'services/state/nodes'), { recursive: true })
		for (const text of [
			'{broken',
			JSON.stringify({
				format: 'pluxel.state',
				formatVersion: 999,
				identity: { kind: 'plugin', node: StateOwner.nodeAddress() },
				state: {},
			}),
			new StateCodec(
				{
					kind: 'plugin',
					node: { ...StateOwner.nodeAddress(), variant: 'fork', forkId: 'other' },
				},
				8192,
			).prepare({}).text,
		]) {
			await writeFile(nodeFile(prefix), text)
			await using host = await createCoreTestHost({ zenfs: storage(prefix) })
			await host.commitExpectFail((change) => change.add(StateOwner.nodeAddress()))
			expect(await readFile(nodeFile(prefix), 'utf8')).toBe(text)
		}
	})

	it('rejects invalid stored schema input and leaves valid defaults read-only on restore', async () => {
		await using disk = await createDiskFixture()
		const node = SchemaOwner.nodeAddress()
		const codec = new StateCodec({ kind: 'plugin', node }, 8192)
		const file = join(disk.path, 'services/state/nodes', `${pluginNodePhysicalKey(node)}.json`)
		await mkdir(join(disk.path, 'services/state/nodes'), { recursive: true })
		const bad = codec.prepare({ title: 42 }).text
		await writeFile(file, bad)
		{
			await using host = createCoreTestHost({ zenfs: storage(disk.path) })
			await host.commitExpectFail((change) => change.add(node))
			expect(await readFile(file, 'utf8')).toBe(bad)
		}
		const stored = codec.prepare({}).text
		await writeFile(file, stored)
		await using host = createCoreTestHost({ zenfs: storage(disk.path) })
		const owner = await host.add(node)
		const restored = await owner.ctx.state.open({}, { schema: Schema })
		expect(restored.state).toEqual({ title: 'default title' })
		expect(() => restored.setState(() => ({ title: 1 }) as never)).toThrow(
			expect.objectContaining({ code: 'invalid_value', cause: expect.any(Array) }),
		)
		expect(() => restored.setState(() => ({ title: 'valid', extra: undefined }))).toThrow(
			expect.objectContaining({ code: 'invalid_value' }),
		)
		expect(restored.state.title).toBe('default title')
		await owner.ctx.state.flush()
		expect(await readFile(file, 'utf8')).toBe(stored)
	})

	it('records batch updates and reentrant subscribers before taking a flush barrier', async () => {
		await using disk = await createDiskFixture()
		await using host = createCoreTestHost({ zenfs: storage(disk.path) })
		const owner = await host.add(StateOwner.nodeAddress())
		await owner.state.flush()
		const runtime = requireStateHost(getCoreTestHostContext(host))
		const initialRevision = runtime.status()[0]!.revision
		const counts: Array<[number, number]> = []
		let reentrantRevision: number | undefined
		const subscription = owner.store.subscribe(({ progress }) => {
			counts.push([progress!, runtime.status()[0]!.revision])
			if (progress === 2) {
				owner.store.setState(() => ({ progress: 3 }))
				reentrantRevision = runtime.status()[0]!.revision
			}
		})
		try {
			batch(() => {
				owner.store.setState(() => ({ progress: 1 }))
				owner.store.setState(() => ({ progress: 2 }))
				expect(counts).toEqual([])
			})
			expect(counts[0]).toEqual([2, initialRevision + 2])
			expect(reentrantRevision).toBe(initialRevision + 3)
			expect(owner.store.state.progress).toBe(3)
			owner.store.setState((previous) => previous)
			await owner.state.flush()
			expect(runtime.status()[0]).toMatchObject({
				revision: initialRevision + 3,
				savedRevision: initialRevision + 3,
			})
			expect(JSON.parse(await readFile(nodeFile(disk.path), 'utf8')).state).toEqual({ progress: 3 })
		} finally {
			subscription.unsubscribe()
		}
	})

	it('settles flush at its captured revision while a later write remains in flight', async () => {
		await using disk = await createDiskFixture()
		const prefix = disk.path
		const firstEntered = Promise.withResolvers<void>()
		const secondEntered = Promise.withResolvers<void>()
		const firstRelease = Promise.withResolvers<void>()
		const secondRelease = Promise.withResolvers<void>()
		let gate = false
		let writes = 0
		const native = {
			...nativeFs,
			promises: {
				...nativeFs.promises,
				async rename(
					from: Parameters<typeof nativeFs.promises.rename>[0],
					to: Parameters<typeof nativeFs.promises.rename>[1],
				) {
					if (gate && String(to).includes('/state/nodes/')) {
						writes++
						if (writes === 1) {
							firstEntered.resolve()
							await firstRelease.promise
						}
						if (writes === 2) {
							secondEntered.resolve()
							await secondRelease.promise
						}
					}
					return nativeFs.promises.rename(from, to)
				},
			},
		}
		await using host = await createCoreTestHost({
			zenfs: { mounts: { '/': { backend: Passthrough, fs: native, prefix } } },
		})
		const owner = await host.add(StateOwner.nodeAddress())
		await owner.state.flush()
		try {
			gate = true
			owner.store.setState((previous) => ({ ...previous, progress: 1 }))
			const first = owner.state.flush()
			owner.store.setState((previous) => ({ ...previous, progress: 2 }))
			const second = owner.state.flush()
			await firstEntered.promise
			firstRelease.resolve()
			await first
			await secondEntered.promise
			expect(JSON.parse(await readFile(nodeFile(prefix), 'utf8')).state.progress).toBe(1)
			secondRelease.resolve()
			await second
			expect(JSON.parse(await readFile(nodeFile(prefix), 'utf8')).state.progress).toBe(2)
		} finally {
			firstRelease.resolve()
			secondRelease.resolve()
		}
	})

	it('reports a save fault, rejects subsequent flush, and never retries during shutdown', async () => {
		await using disk = await createDiskFixture()
		const prefix = disk.path
		let fail = false
		let attempts = 0
		const native = {
			...nativeFs,
			promises: {
				...nativeFs.promises,
				async rename(
					from: Parameters<typeof nativeFs.promises.rename>[0],
					to: Parameters<typeof nativeFs.promises.rename>[1],
				) {
					if (fail && String(to).includes('/state/nodes/')) {
						attempts++
						throw Object.assign(new Error('disk write rejected'), { code: 'EIO' })
					}
					return nativeFs.promises.rename(from, to)
				},
			},
		}
		const host = await createCoreTestHost({
			zenfs: { mounts: { '/': { backend: Passthrough, fs: native, prefix } } },
		})
		const owner = await host.add(StateOwner.nodeAddress())
		await owner.state.flush()
		fail = true
		owner.store.setState((previous) => ({ ...previous, candidate: true }))
		await expect(owner.state.flush()).rejects.toMatchObject({ code: 'save_failed' })
		expect(owner.store.state.candidate).toBe(true)
		expect(JSON.parse(await readFile(nodeFile(prefix), 'utf8')).state).not.toHaveProperty(
			'candidate',
		)
		await expect(owner.state.flush()).rejects.toMatchObject({ code: 'save_failed' })
		await expect(host.dispose()).rejects.toThrow(AggregateError)
		expect(attempts).toBe(1)
	})

	it('opens Plugin state and writes Host documents despite an unrelated readonly mount', async () => {
		await using disk = await createDiskFixture()
		const prefix = disk.path
		await using host = createCoreTestHost({
			zenfs: {
				mounts: {
					'/': InMemory,
					'/assets': { backend: Passthrough, fs: nativeFs, prefix, readOnly: true },
				},
			},
		})
		const owner = await host.add(StateOwner.nodeAddress())
		owner.store.setState((previous) => ({ ...previous, title: 'saved' }))
		await owner.state.flush()
		const documents = requireHostDocuments(getCoreTestHostContext(host), 'config')
		await documents.put('config.json', 'saved config')
		expect(await documents.getText('config.json')).toBe('saved config')
	})

	it('refuses writable open on a readonly Host while allowing Host document reads', async () => {
		await using disk = await createDiskFixture()
		const prefix = disk.path
		{
			const host = await createCoreTestHost({ zenfs: storage(prefix) })
			try {
				await requireHostDocuments(getCoreTestHostContext(host), 'config').put('a', 'confirmed')
			} finally {
				await host.dispose()
			}
		}
		const host = await createCoreTestHost({
			zenfs: { mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix, readOnly: true } } },
		})
		try {
			const documents = requireHostDocuments(getCoreTestHostContext(host), 'config')
			expect(await documents.getText('a')).toBe('confirmed')
			await expect(documents.put('a', 'next')).rejects.toMatchObject({ code: 'EROFS' })
		} finally {
			await host.dispose()
		}
		await using readonly = await createCoreTestHost({
			zenfs: { mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix, readOnly: true } } },
		})
		await readonly.commitExpectFail((change) => change.add(StateOwner.nodeAddress()))
	})

	it('serializes complete Host document updates and publishes only confirmed candidates', async () => {
		await using disk = await createDiskFixture()
		const prefix = disk.path
		const host = await createCoreTestHost({ zenfs: storage(prefix) })
		try {
			const documents = requireHostDocuments(getCoreTestHostContext(host), 'config')
			await Promise.all([documents.put('a', 'one'), documents.put('b', 'two')])
			expect(await documents.getText('a')).toBe('one')
			expect(await documents.getText('b')).toBe('two')
		} finally {
			await host.dispose()
		}
		const reopened = await createCoreTestHost({ zenfs: storage(prefix) })
		try {
			const documents = requireHostDocuments(getCoreTestHostContext(reopened), 'config')
			expect(await documents.getText('a')).toBe('one')
			expect(await documents.getText('b')).toBe('two')
		} finally {
			await reopened.dispose()
		}
	})

	it('detaches and freezes accepted snapshots and rejects invalid changes atomically', async () => {
		await using host = createCoreTestHost({ state: { maxSnapshotBytes: 512 } })
		const { ctx } = await host.add(UnusedOwner.nodeAddress())
		const runtime = requireStateHost(getCoreTestHostContext(host))
		const input = { items: [{ name: 'first' }], progress: 0 }
		const store = await ctx.state.open<unknown>(input)
		await ctx.state.flush()
		const snapshot = store.state as typeof input
		input.items[0]!.name = 'caller can still change input'
		expect(snapshot.items[0]!.name).toBe('first')
		expect(() => snapshot.items.push({ name: 'forbidden' })).toThrow(TypeError)
		expect(() => (snapshot.items[0]!.name = 'forbidden')).toThrow(TypeError)
		const changed = { ...snapshot, progress: 1 }
		store.setState(() => changed)
		expect(store.state).not.toBe(changed)
		expect((store.state as typeof input).items).toBe(snapshot.items)
		expect(Object.isFrozen(changed)).toBe(false)

		const revision = runtime.status()[0]!.revision
		const current = store.state
		const circular: { self?: unknown } = {}
		circular.self = circular
		const invalid = [
			undefined,
			{ field: undefined },
			[undefined],
			Array(1),
			NaN,
			Infinity,
			Symbol(),
			1n,
			new Date(),
			() => true,
			circular,
			'\uD800',
			{ ['\uDFFF']: true },
			Object.defineProperty({}, 'hidden', { value: 1 }),
			{
				get property() {
					throw new Error('getter must never be read')
				},
			},
		]
		const listener = vi.fn()
		const subscription = store.subscribe(listener)
		try {
			for (const value of invalid)
				expect(() => store.setState(() => value)).toThrow(
					expect.objectContaining({ code: 'invalid_value' }),
				)
			expect(() => store.setState(() => '😀'.repeat(125))).toThrow(
				expect.objectContaining({ code: 'budget_exceeded' }),
			)
			expect(store.state).toBe(current)
			expect(listener).not.toHaveBeenCalled()
			expect(runtime.status()[0]!.revision).toBe(revision)
			await ctx.state.flush()
		} finally {
			subscription.unsubscribe()
		}
	})

	it('checks exact document byte limits and rejects unpaired surrogates', () => {
		expect(() => assertDocumentBudget('', 1)).not.toThrow()
		for (const text of ['hello', 'é', '漢字', '😀', 'a😀b']) {
			const bytes = new TextEncoder().encode(text).byteLength
			expect(() => assertDocumentBudget(text, bytes)).not.toThrow()
			expect(() => assertDocumentBudget(text, bytes - 1)).toThrow(`${bytes - 1} UTF-8 bytes`)
		}
		for (const text of ['\uD800', '\uDFFF', 'a\uD800😀\uDFFF'])
			expect(() => assertDocumentBudget(text, 100)).toThrow('unpaired')
	})

	it('uses the fixed InMemory default and allocates no Store for plugins that never open', async () => {
		const host = createCoreTestHost()
		try {
			const unused = await host.add(UnusedOwner.nodeAddress())
			expect(unused.ctx.fs).toBeTypeOf('function')
			expect(unused.ctx.state).toBeDefined()
			expect(requireStateHost(getCoreTestHostContext(host)).status()).toEqual([])
		} finally {
			await host.dispose()
		}
	})
})
