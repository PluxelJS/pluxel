import { describe, expect, it } from 'vitest'
import {
	BasePlugin,
	PLUXEL_SPEC,
	Plugin,
	StateError,
	type PluginDefinitionAddress,
} from '@pluxel/core'
import {
	consumePluginDefinitionCandidate,
	createCoreContextHostWithFacilities,
	requirePluginService,
	requireStateHost,
} from '@pluxel/core/internal'
import { createCoreTestHost, getCoreTestHostContext } from '@pluxel/core/internal/test'
import { __setPluginDefinition, PLUGIN_LOWERING_ABI_VERSION } from '@pluxel/core/toolchain'
import { snapshotCoreFacilities } from '../../src/context/core-facilities'
import type { CoreDocumentStorage } from '../../src/storage/documents'

let seq = 0
function defAddr(exportName: string): PluginDefinitionAddress {
	return {
		entry: {
			kind: 'source-entry',
			sourceSpace: 'app',
			path: `tests/state-refinements-${++seq}.ts`,
		},
		exportName,
	}
}

function createStatePlugin() {
	class StatePlugin extends BasePlugin {
		static readonly [PLUXEL_SPEC] = { forkable: true } as const
	}
	Plugin()(StatePlugin)
	__setPluginDefinition(StatePlugin, {
		abiVersion: PLUGIN_LOWERING_ABI_VERSION,
		kind: 'plugin',
		definition: defAddr('StatePlugin'),
		forkable: true,
	})
	return StatePlugin
}

const StatePlugin = createStatePlugin()
type StatePlugin = InstanceType<typeof StatePlugin>

describe('State platform API refinements', () => {
	it('accepts explicit durable: false on session backing and rejects durable: true', async () => {
		await using host = createCoreTestHost()
		const owner = await host.add(StatePlugin)
		await expect(owner.ctx.state.open({ count: 0 }, { durable: true })).rejects.toMatchObject({
			code: 'durability_unavailable',
		})
		const store = await owner.ctx.state.open({ count: 0 }, { durable: false })
		expect(store.state.count).toBe(0)
	})

	it('honors AbortSignal on open() and flush() for both pre-aborted and in-flight cancellation', async () => {
		const readEntered = Promise.withResolvers<void>()
		const readRelease = Promise.withResolvers<string | undefined>()
		const writeEntered = Promise.withResolvers<void>()
		const writeRelease = Promise.withResolvers<void>()
		let holdReads = true
		let holdWrites = false
		let stored: string | undefined

		const documents: CoreDocumentStorage = {
			async getText() {
				if (holdReads) {
					readEntered.resolve()
					return await readRelease.promise
				}
				return stored
			},
			async put(_key, value) {
				if (holdWrites) {
					writeEntered.resolve()
					await writeRelease.promise
				}
				stored = value
			},
			async stat() {
				return {}
			},
		}

		const facilities = snapshotCoreFacilities({}, () => () => ({
			documents: { open: () => documents, retention: () => 'session' },
		}))
		const root = createCoreContextHostWithFacilities({}, facilities).createRoot()
		const registry = requirePluginService(root)
		const add = registry.beginUpdate()
		add.materializeNode(StatePlugin.nodeAddress(), consumePluginDefinitionCandidate(StatePlugin))
		await add.commit()
		const owner = registry.getInstance(StatePlugin.nodeAddress()) as StatePlugin

		try {
			// Pre-aborted open() rejects immediately before touching storage.
			const preOpenReason = new Error('pre-open-abort')
			await expect(
				owner.ctx.state.open({ v: 1 }, { signal: AbortSignal.abort(preOpenReason) }),
			).rejects.toBe(preOpenReason)

			// Mid-flight open() abort rejects caller without breaking underlying restore.
			const openController = new AbortController()
			const openReason = new Error('mid-open-abort')
			const opening = owner.ctx.state.open({ v: 1 }, { signal: openController.signal })
			await readEntered.promise
			openController.abort(openReason)
			await expect(opening).rejects.toBe(openReason)

			// Complete restore and open successfully.
			holdReads = false
			readRelease.resolve(undefined)
			const store = await owner.ctx.state.open({ v: 1 })
			expect(store.state.v).toBe(1)

			// Pre-aborted flush() rejects immediately.
			const preFlushReason = new Error('pre-flush-abort')
			await expect(
				owner.ctx.state.flush({ signal: AbortSignal.abort(preFlushReason) }),
			).rejects.toBe(preFlushReason)

			// Mid-flight flush() abort rejects caller while underlying save can finish.
			holdWrites = true
			store.setState(() => ({ v: 2 }))
			const flushController = new AbortController()
			const flushReason = new Error('mid-flush-abort')
			const flushing = owner.ctx.state.flush({ signal: flushController.signal })
			await writeEntered.promise
			flushController.abort(flushReason)
			await expect(flushing).rejects.toBe(flushReason)

			holdWrites = false
			writeRelease.resolve()
			await owner.ctx.state.flush()
		} finally {
			readRelease.resolve(undefined)
			writeRelease.resolve()
			const remove = registry.beginUpdate()
			remove.dematerializeNode(StatePlugin.nodeAddress())
			await remove.commit()
			await root.effects.dispose()
		}
	})

	it('throws StateError with code closed when StateHostService is used after host close and accepts PluginNodeTarget on recover()', async () => {
		const host = createCoreTestHost()
		const root = getCoreTestHostContext(host)
		const stateHost = requireStateHost(root)
		const east = StatePlugin.fork('east')

		// Recover on unmaterialized targets reports StateError('not_open') for both class and fork targets.
		await expect(stateHost.recover(StatePlugin, 'retry')).rejects.toMatchObject({
			name: 'StateError',
			code: 'not_open',
		})
		await expect(stateHost.recover(east, 'discard')).rejects.toMatchObject({
			name: 'StateError',
			code: 'not_open',
		})

		await host.close()

		// After disposal, StateRuntime.assertOpen() throws StateError('closed') (note: root owner invocation is closed first).
		// Verify directly against a fresh host whose root.effects disposed without closeOwnerInvocations.
		const facilities = snapshotCoreFacilities({}, () => () => ({
			documents: {
				open: () => ({
					getText: async () => undefined,
					put: async () => {},
					stat: async () => ({}),
				}),
				retention: () => 'session',
			},
		}))
		const directRoot = createCoreContextHostWithFacilities({}, facilities).createRoot()
		const directStateHost = requireStateHost(directRoot)
		await directRoot.effects.dispose()

		await expect(directStateHost.flushPending()).rejects.toSatisfy(
			(error: unknown) => error instanceof StateError && error.code === 'closed',
		)
		await expect(directStateHost.recover(StatePlugin, 'retry')).rejects.toSatisfy(
			(error: unknown) => error instanceof StateError && error.code === 'closed',
		)
	})
})
