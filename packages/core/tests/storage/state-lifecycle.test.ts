import * as nativeFs from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { dirname, join } from 'node:path'
import { BasePlugin, Plugin } from '@pluxel/core'
import { enterOwnerInvocation } from '@pluxel/core/invocation'
import { Store } from '@pluxel/core/store'
import * as v from 'valibot'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { InMemory, Passthrough } from '../../src/fs'
import { pluginNodePhysicalKey } from '../../src/internal/plugin-address'
import { createCoreTestHost, getCoreTestHostContext } from '../../src/internal-test'
import { requireStateHost } from '../../src/internal/storage'
import { StateCodec } from '../../src/state/codec'

@Plugin({ forkable: true })
class HandleOwner extends BasePlugin {
	readonly state = this.ctx.state
	admission() {
		return enterOwnerInvocation(this.ctx)
	}
}

@Plugin()
class LazyOwner extends BasePlugin {
	state() {
		return this.ctx.state
	}
}

function nodeFile(prefix: string, owner: typeof HandleOwner | typeof LazyOwner): string {
	return join(prefix, 'services/state/nodes', `${pluginNodePhysicalKey(owner.nodeAddress())}.json`)
}

describe('State native Store admission and generation lifetime', () => {
	it('rejects an explicit null snapshot budget while accepting omitted or undefined budgets', async () => {
		// Exercise invalid JavaScript input without widening the public contract.
		expect(() => createCoreTestHost({ state: { maxSnapshotBytes: null } } as never)).toThrow(
			'maxSnapshotBytes must be a positive safe integer',
		)
		await using omitted = createCoreTestHost()
		await using explicitUndefined = createCoreTestHost({
			state: { maxSnapshotBytes: undefined },
		})
		expect(requireStateHost(getCoreTestHostContext(omitted)).status()).toEqual([])
		expect(requireStateHost(getCoreTestHostContext(explicitUndefined)).status()).toEqual([])
	})

	it('rejects non-JSON and asynchronous initializers before acquiring a writer', async () => {
		await using host = createCoreTestHost()
		const { state } = await host.add(HandleOwner.nodeAddress())
		await expect(state.flush()).rejects.toMatchObject({ code: 'not_open' })
		for (const input of [undefined, Symbol(), 1n, () => 42] as const)
			expect(() => state.open(input as never)).toThrow(
				expect.objectContaining({ code: 'invalid_value' }),
			)
		const asyncSchema = v.pipeAsync(
			v.string(),
			v.checkAsync(async () => true),
		)
		expect(() => state.open('value', { schema: asyncSchema })).toThrow(TypeError)
		expect(() => state.open(42 as never, { schema: v.string() })).toThrow(
			expect.objectContaining({ code: 'invalid_value', cause: expect.any(Array) }),
		)
		expect(requireStateHost(getCoreTestHostContext(host)).status()).toEqual([])
		const store = await state.open({})
		expect(store).toBeInstanceOf(Store)
		await state.flush()
	})

	it.each(['session', 'unknown'] as const)(
		'rejects durable open on %s backing before acquiring a Store and on subsequent calls',
		async (retention) => {
			await using disk = await createDiskFixture()
			await using host = createCoreTestHost({
				zenfs:
					retention === 'session'
						? undefined
						: { mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix: disk.path } } },
			})
			const { state } = await host.add(HandleOwner.nodeAddress())
			const error = {
				code: 'durability_unavailable',
				message: expect.stringContaining(retention),
				identity: { kind: 'plugin', node: HandleOwner.nodeAddress() },
			}
			await expect(state.open({}, { durable: true })).rejects.toMatchObject(error)
			expect(requireStateHost(getCoreTestHostContext(host)).status()).toEqual([])
			await expect(stat(join(disk.path, 'services/state/nodes'))).rejects.toMatchObject({
				code: 'ENOENT',
			})

			const opening = state.open({})
			await expect(state.open({}, { durable: true })).rejects.toMatchObject(error)
			expect(() => state.open({}, { durable: true, schema: v.object({}) })).toThrow(TypeError)
			expect(await state.open({})).toBe(await opening)
		},
	)

	it('rejects malformed durability options before selecting the default Store', async () => {
		await using host = createCoreTestHost()
		const { state } = await host.add(HandleOwner.nodeAddress())
		for (const options of [{ durable: 'yes' }, { durable: true, typo: true }])
			expect(() => state.open({}, options as never)).toThrow(TypeError)
		expect(requireStateHost(getCoreTestHostContext(host)).status()).toEqual([])
	})

	it('reopens flushed data on the declared durable snapshot mount and retains the native schema', async () => {
		await using disk = await createDiskFixture()
		const directory = '/services/state/nodes'
		const zenfs = {
			mounts: {
				'/': InMemory,
				[directory]: { backend: Passthrough, fs: nativeFs, prefix: disk.path },
			},
			durableMounts: [directory],
		}
		const schema = v.object({ visits: v.number() })
		{
			await using host = createCoreTestHost({ zenfs })
			const { state } = await host.add(HandleOwner.nodeAddress())
			const opening = state.open({ visits: 0 }, { durable: true, schema })
			const sharing = state.open({ visits: 1 }, { schema })
			expect(() => state.open({}, { schema: v.object({}) })).toThrow(TypeError)
			expect(() => state.open({})).toThrow(TypeError)
			const store = await opening
			expectTypeOf(store).toEqualTypeOf<Store<{ visits: number }>>()
			expect(await sharing).toBe(store)
			expect(store.state.visits).toBe(0)
			store.setState(() => ({ visits: 5 }))
			await state.flush()
		}
		await using reopened = createCoreTestHost({ zenfs })
		const { state } = await reopened.add(HandleOwner.nodeAddress())
		const store = await state.open({ visits: 0 }, { durable: true, schema })
		expect(store.state.visits).toBe(5)
	})

	it('borrows State without creating a native Store or allocating a writer before open', async () => {
		await using disk = await createDiskFixture()
		const prefix = disk.path
		await using host = await createCoreTestHost({
			zenfs: { mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } } },
		})
		const owner = await host.add(HandleOwner.nodeAddress())
		expect(owner.state).toBeDefined()
		expect(requireStateHost(getCoreTestHostContext(host)).status()).toEqual([])
		await expect(stat(nodeFile(prefix, HandleOwner))).rejects.toMatchObject({ code: 'ENOENT' })
		await host.remove(HandleOwner.nodeAddress())
		expect(requireStateHost(getCoreTestHostContext(host)).status()).toEqual([])
	})

	it.each(['existing', 'late'] as const)(
		'automatically saves lazy open after publication with an %s service handle',
		async (handle) => {
			await using disk = await createDiskFixture()
			const prefix = disk.path
			const ownerClass = handle === 'existing' ? HandleOwner : LazyOwner
			const file = nodeFile(prefix, ownerClass)
			const initial = Promise.withResolvers<void>()
			const updated = Promise.withResolvers<void>()
			let writes = 0
			const native = {
				...nativeFs,
				promises: {
					...nativeFs.promises,
					async rename(...args: Parameters<typeof nativeFs.promises.rename>) {
						await nativeFs.promises.rename(...args)
						if (String(args[1]) === file) {
							writes++
							if (writes === 1) initial.resolve()
							else updated.resolve()
						}
					},
				},
			}
			await using host = await createCoreTestHost({
				zenfs: { mounts: { '/': { backend: Passthrough, fs: native, prefix } } },
			})
			const owner = await host.add(ownerClass.nodeAddress())
			expect(requireStateHost(getCoreTestHostContext(host)).status()).toEqual([])
			const state = owner instanceof HandleOwner ? owner.state : owner.state()
			const store = await state.open({ value: 'initial' })
			await initial.promise
			expect(JSON.parse(await readFile(file, 'utf8')).state).toEqual({ value: 'initial' })
			store.setState(() => ({ value: 'updated' }))
			await updated.promise
			expect(JSON.parse(await readFile(file, 'utf8')).state).toEqual({ value: 'updated' })
		},
	)

	it.each([
		['Plugin', 'existing'],
		['Host', 'existing'],
		['Plugin', 'missing'],
		['Host', 'missing'],
	] as const)(
		'drains accepted restoration on %s stop with %s backing, rejects late results and releases the writer',
		async (target, backing) => {
			await using disk = await createDiskFixture()
			const prefix = disk.path
			const file = nodeFile(prefix, HandleOwner)
			const text = new StateCodec(
				{ kind: 'plugin', node: HandleOwner.nodeAddress() },
				10000,
			).prepare({ value: 'confirmed' }).text
			await mkdir(dirname(file), { recursive: true })
			if (backing === 'existing') await writeFile(file, text)
			const entered = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			const native = {
				...nativeFs,
				promises: {
					...nativeFs.promises,
					stat: new Proxy(nativeFs.promises.stat, {
						async apply(operation, receiver, args): ReturnType<typeof nativeFs.promises.stat> {
							if (String(args[0]) === file) {
								entered.resolve()
								await release.promise
							}
							return Reflect.apply(operation, receiver, args)
						},
					}),
				},
			}
			await using host = await createCoreTestHost({
				zenfs: { mounts: { '/': { backend: Passthrough, fs: native, prefix } } },
			})
			const owner = await host.add(HandleOwner.nodeAddress())
			const opening = owner.state.open({ seed: 'unpublished candidate' })
			const sharing = owner.state.open({})
			void opening.catch(() => {})
			void sharing.catch(() => {})
			let stopping: Promise<void> | undefined
			const admission =
				target === 'Plugin' ? owner.admission() : enterOwnerInvocation(getCoreTestHostContext(host))
			const closed = Promise.withResolvers<void>()
			admission.signal.addEventListener(
				'abort',
				() => {
					closed.resolve()
				},
				{ once: true },
			)
			try {
				await entered.promise
				let stopped = false
				stopping = target === 'Plugin' ? host.remove(HandleOwner.nodeAddress()) : host.dispose()
				void stopping.then((): undefined => {
					stopped = true
					return undefined
				})
				await closed.promise
				admission.dispose()
				await expect(owner.state.open({})).rejects.toThrow('Plugin owner stopped')
				await expect(owner.state.flush()).rejects.toThrow('Plugin owner stopped')
				expect(stopped).toBe(false)
				release.resolve()
				await expect(opening).rejects.toThrow('Plugin owner stopped')
				await expect(sharing).rejects.toThrow('Plugin owner stopped')
				await stopping
				const persisted = await readFile(file, 'utf8').catch((error: unknown): undefined => {
					if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
					throw error
				})
				expect(persisted).toBe(backing === 'existing' ? text : undefined)
				await host.dispose()
				await using reopened = await createCoreTestHost({
					zenfs: { mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } } },
				})
				const replacement = await reopened.add(HandleOwner.nodeAddress())
				const restored = await replacement.state.open<Record<string, string>>({})
				expect(restored.state.value).toBe(backing === 'existing' ? 'confirmed' : undefined)
				expect(restored.state.seed).toBeUndefined()
				expect(restored.state.stale).toBeUndefined()
			} finally {
				admission.dispose()
				release.resolve()
				await opening.catch(() => {})
				await stopping
			}
		},
	)
})
