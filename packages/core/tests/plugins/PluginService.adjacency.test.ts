import {
	BasePlugin,
	Plugin,
	definePluginRef,
	withCoreInternalTestHost,
} from '@pluxel/core/internal/test'
import {
	PLUXEL_SPEC,
	comparePluginNodeAddress,
	parsePluginNodeAddress,
	type PluginInit,
} from '@pluxel/core'
import { requirePluginService } from '@pluxel/core/internal'
import { describe, expect, it } from 'vitest'

@Plugin()
class AdjacencyProvider extends BasePlugin {}

@Plugin()
class AdjacencyRequiredConsumer extends BasePlugin {
	constructor(readonly provider: AdjacencyProvider) {
		super()
	}
}

const AdjacencyProviderRef = definePluginRef<AdjacencyProvider>()

@Plugin()
class AdjacencyOptionalConsumer extends BasePlugin {
	override init(init: PluginInit): void {
		init.optional(AdjacencyProviderRef)
	}
}

@Plugin()
class AdjacencyIsolated extends BasePlugin {}

describe('PluginService committed dependency adjacency', () => {
	it('projects canonical required and optional address edges including isolated nodes', async () => {
		await withCoreInternalTestHost(async (host) => {
			const registry = requirePluginService(host.ctx)
			host.add([
				AdjacencyProvider,
				AdjacencyRequiredConsumer,
				AdjacencyOptionalConsumer,
				AdjacencyIsolated,
			])

			const pending = registry.readCommittedDependencyAdjacency()
			expect(pending).toEqual({ nodes: [], required: [], optional: [] })

			await host.commit()
			const adjacency = registry.readCommittedDependencyAdjacency()
			const provider = parsePluginNodeAddress(AdjacencyProvider.nodeAddress())
			const requiredConsumer = parsePluginNodeAddress(AdjacencyRequiredConsumer.nodeAddress())
			const optionalConsumer = parsePluginNodeAddress(AdjacencyOptionalConsumer.nodeAddress())
			const isolated = parsePluginNodeAddress(AdjacencyIsolated.nodeAddress())

			expect(adjacency.nodes).toEqual(
				[provider, requiredConsumer, optionalConsumer, isolated].sort(comparePluginNodeAddress),
			)
			expect(adjacency.required).toEqual([{ consumer: requiredConsumer, provider }])
			expect(adjacency.optional).toEqual([{ consumer: optionalConsumer, provider }])
			expect(adjacency.nodes).toContainEqual(isolated)
			expect(Object.isFrozen(adjacency)).toBe(true)
			expect(Object.isFrozen(adjacency.nodes)).toBe(true)
			expect(Object.isFrozen(adjacency.required[0])).toBe(true)
			expect(Object.isFrozen(adjacency.optional[0])).toBe(true)
		})
	})

	it('reports removing and adding unrelated plugins as distinct changes', async () => {
		await withCoreInternalTestHost(async (host) => {
			const before = await host.start(AdjacencyProvider)
			const removed = before.ctx.pluginInfo.nodeSlot
			host.remove(AdjacencyProvider)
			host.add(AdjacencyIsolated)
			const { pluginChanges } = await host.commit()
			expect(pluginChanges.removed).toEqual([removed])
			expect(pluginChanges.added).toEqual([host.require(AdjacencyIsolated).ctx.pluginInfo.nodeSlot])
			expect(pluginChanges.replaced).toEqual([])
		})
	})

	it('reuses the committed projection and resolves its edges against that publication', async () => {
		await withCoreInternalTestHost(async (host) => {
			const registry = requirePluginService(host.ctx)
			host.add([AdjacencyProvider, AdjacencyOptionalConsumer])
			await host.commit()
			const before = registry.readCommittedDependencyAdjacency()
			expect(registry.readCommittedDependencyAdjacency()).toBe(before)
			const consumer = parsePluginNodeAddress(AdjacencyOptionalConsumer.nodeAddress())
			const provider = parsePluginNodeAddress(AdjacencyProvider.nodeAddress())
			expect(before.nodes).toContainEqual(consumer)

			host.remove(AdjacencyOptionalConsumer)
			await host.commit()
			const after = registry.readCommittedDependencyAdjacency()
			expect(after.nodes).toEqual([provider])
			expect(after.optional).toEqual([])
			expect(before.optional).toEqual([{ consumer, provider }])
			expect(after).not.toBe(before)
		})
	})
})

@Plugin()
class SharedProvider extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
	identity() {
		return this.ctx.pluginInfo.nodeAddress
	}
}

const SharedRef = definePluginRef<SharedProvider>()
@Plugin()
class ReroutedClient extends BasePlugin {
	snapshot?: SharedProvider
	constructor(readonly selected: SharedProvider) {
		super()
	}
	override init(init: PluginInit) {
		const snapshot = init.optional(SharedRef)
		this.snapshot = snapshot
	}
}

it('tracks the optional default separately when a required input uses another fork', async () => {
	await withCoreInternalTestHost(async (host) => {
		const fork = host.fork(SharedProvider, 'secondary')
		host.add([SharedProvider, ReroutedClient])
		host.override(ReroutedClient, SharedProvider, fork)
		await host.commit()
		const client = host.require(ReroutedClient)
		const secondary = host.require(fork)
		expect(client.selected.identity()).toEqual(fork)
		expect(client.snapshot?.identity()).toEqual(
			parsePluginNodeAddress(SharedProvider.nodeAddress()),
		)
		host.restart(SharedProvider)
		await host.commit()
		const next = host.require(ReroutedClient)
		expect(next === client).toBe(false)
		expect(next.snapshot?.identity()).toEqual(parsePluginNodeAddress(SharedProvider.nodeAddress()))
		expect(host.require(fork)).toBe(secondary)
	})
})

@Plugin()
class DownstreamClient extends BasePlugin {
	constructor(readonly client: ReroutedClient) {
		super()
	}
	sources() {
		return [this.client.selected.identity(), this.client.snapshot?.identity()]
	}
}

it('refreshes the live downstream chain on rebind and optional withdrawal, then cascades required removal', async () => {
	await withCoreInternalTestHost(async (host) => {
		const primary = parsePluginNodeAddress(SharedProvider.nodeAddress())
		const fork = host.fork(SharedProvider, 'secondary')
		host.add([SharedProvider, ReroutedClient, DownstreamClient, AdjacencyIsolated])
		await host.commit()
		const first = host.require(DownstreamClient)
		const isolated = host.require(AdjacencyIsolated)
		const secondary = host.require(fork)
		expect(first.sources()).toEqual([primary, primary])

		host.override(ReroutedClient, SharedProvider, fork)
		const { pluginChanges } = await host.commit()
		const rerouted = host.require(DownstreamClient)
		expect(pluginChanges.replaced).toEqual([])
		expect(rerouted === first).toBe(false)
		expect(rerouted.sources()).toEqual([fork, primary])
		expect(() => first.sources()).toThrow(/stopped|withdrawn/i)

		host.remove(SharedProvider)
		await host.commit()
		const optionalGone = host.require(DownstreamClient)
		expect(optionalGone === rerouted).toBe(false)
		expect(optionalGone.sources()).toEqual([fork, undefined])
		expect(host.require(fork)).toBe(secondary)

		host.remove(fork)
		await host.commit()
		expect(host.has(ReroutedClient)).toBe(false)
		expect(host.has(DownstreamClient)).toBe(false)
		expect(host.require(AdjacencyIsolated)).toBe(isolated)
	})
})
