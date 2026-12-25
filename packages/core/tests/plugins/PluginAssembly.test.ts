import { expect, it } from 'vitest'
import * as v from 'valibot'
import {
	BasePlugin,
	definePluginRef,
	parsePluginNodeAddress,
	Plugin,
	PluginPart,
	type Context,
	type PluginInit,
} from '@pluxel/core'
import { consumePluginDefinitionCandidate, requirePluginService } from '@pluxel/core/internal'
import {
	createCoreInternalTestHost,
	createCoreTestHost,
	getCoreTestHostContext,
} from '@pluxel/core/internal/test'
import { lowerTestReplacement } from './lowering-helper'
import { validateConfigRecord } from '../../src/services/config/ops'

export abstract class Counter extends BasePlugin {
	abstract subscribe(): () => void
	abstract next(): readonly [source: string, value: number]
}

const CounterConfig = v.object({ source: v.string() })

@Plugin({ provides: Counter })
export class CounterStore extends Counter {
	static readonly forkable = true
	declare static readonly $spec: typeof CounterConfig
	private readonly config = this.$use.config(CounterConfig)
	private readonly counters = new Map<Context, number>()
	private ready = false
	get subscribers() {
		return this.counters.size
	}

	protected override init() {
		this.ready = true
		return () => {
			this.ready = false
		}
	}

	override subscribe() {
		const caller = this.ctx.caller
		if (!this.ready || !caller) throw new Error('A running caller needs a ready counter')
		const counters = this.counters
		counters.set(caller, 0)
		return () => {
			counters.delete(caller)
		}
	}

	override next(): readonly [string, number] {
		const caller = this.ctx.caller
		if (!caller) throw new Error('Missing caller')
		const current = this.counters.get(caller)
		if (current === undefined) throw new Error('Counter is not subscribed')
		const value = current + 1
		this.counters.set(caller, value)
		return [this.config.source, value]
	}
}

const DashboardConfig = v.object({ region: v.string() })
const TileConfig = v.object({ metric: v.string() })

class CounterTile extends PluginPart<CounterPanel> {
	declare static readonly $spec: typeof TileConfig
	private readonly config = this.$use.config(TileConfig)

	constructor(private readonly counter: Counter) {
		super()
	}

	protected override init() {
		return this.counter.subscribe()
	}

	read() {
		const [source, value] = this.counter.next()
		return { title: `${this.parent.region} ${this.config.metric}`, source, value }
	}
}

class CounterPanel extends PluginPart<Dashboard> {
	declare static readonly $spec: {
		readonly parts: { readonly orders: typeof CounterTile; readonly refunds: typeof CounterTile }
	}
	private readonly orders = this.$use.part(CounterTile)
	private readonly refunds = this.$use.part(CounterTile)

	get region() {
		return this.parent.region
	}

	read() {
		return [this.orders.read(), this.refunds.read()]
	}
}

@Plugin()
export class Dashboard extends BasePlugin {
	static readonly forkable = true
	declare static readonly $spec: {
		readonly config: typeof DashboardConfig
		readonly parts: { readonly panel: typeof CounterPanel }
	}
	private readonly config = this.$use.config(DashboardConfig)
	private readonly panel = this.$use.part(CounterPanel)

	get region() {
		return this.config.region
	}

	read() {
		return this.panel.read()
	}
}

function dashboardConfig(region: string) {
	return { region, panel: { orders: { metric: 'orders' }, refunds: { metric: 'refunds' } } }
}

it('assembles scoped Part counters and reroutes only the selected dashboard fork', async () => {
	await using host = createCoreTestHost()
	const east = Dashboard.fork('east')
	const west = Dashboard.fork('west')
	const backup = CounterStore.fork('backup')
	await host.commit((change) => {
		change.add(CounterStore, { initialConfig: { source: 'primary' } })
		change.add(backup, { initialConfig: { source: 'backup' } })
		change.dependencies.setDefault({ token: Counter, provider: CounterStore })
		change.add(east, { initialConfig: dashboardConfig('East') })
		return change.add(west, { initialConfig: dashboardConfig('West') })
	})
	const oldEast = host.require(east)
	const currentWest = host.require(west)
	expect(host.require(CounterStore).subscribers).toBe(4)
	expect(oldEast.read()).toEqual([
		{ title: 'East orders', source: 'primary', value: 1 },
		{ title: 'East refunds', source: 'primary', value: 1 },
	])
	expect(currentWest.read()).toEqual([
		{ title: 'West orders', source: 'primary', value: 1 },
		{ title: 'West refunds', source: 'primary', value: 1 },
	])

	await host.commit((change) =>
		change.dependencies.setOverride({ consumer: east, token: Counter, provider: backup }),
	)
	expect(host.require(CounterStore).subscribers).toBe(2)
	expect(host.require(backup).subscribers).toBe(2)
	expect(() => oldEast.read()).toThrow(/stopped|withdrawn/i)
	const updatedEast = host.require(east)
	expect(updatedEast.read()).toEqual([
		{ title: 'East orders', source: 'backup', value: 1 },
		{ title: 'East refunds', source: 'backup', value: 1 },
	])
	const unchangedWest = host.require(west)
	expect(unchangedWest.read()).toEqual([
		{ title: 'West orders', source: 'primary', value: 2 },
		{ title: 'West refunds', source: 'primary', value: 2 },
	])
})

it.each([
	{ patch: { region: 42 }, path: ['region'] },
	{
		patch: { panel: { orders: { metric: 42 }, refunds: { metric: 'refunds' } } },
		path: ['panel', 'orders', 'metric'],
	},
])(
	'keeps the exact error path $path when validating the assembled dashboard',
	async ({ patch, path }) => {
		const { config } = consumePluginDefinitionCandidate(Dashboard).declaration
		await expect(
			validateConfigRecord(config!.schema, { ...dashboardConfig('East'), ...patch }),
		).resolves.toMatchObject({
			ok: false,
			errors: { _root: { [path[0]!]: [expect.objectContaining({ path })] } },
		})
	},
)

it('refuses Part construction without an owning generation', () => {
	expect(() => Reflect.construct(CounterTile, [])).toThrow(/can only be constructed by Core/)
})

const DefaultCounter = definePluginRef<Counter>()

@Plugin()
export class OptionalCounterClient extends BasePlugin {
	connected = false

	protected override init(setup: PluginInit) {
		const counter = setup.optional(DefaultCounter)
		this.connected = counter !== undefined
	}
}

it('only binds an abstract default for required dependency requests', async () => {
	await using host = createCoreTestHost()
	await host.commit((change) => {
		change.add(CounterStore, { initialConfig: { source: 'primary' } })
		change.dependencies.setDefault({ token: Counter, provider: CounterStore })
		return change.add(OptionalCounterClient)
	})
	const observer = host.require(OptionalCounterClient)
	expect(observer.connected).toBe(false)
})

@Plugin({ provides: Counter })
class AlternateStore extends Counter {
	override subscribe() {
		return () => {}
	}
	override next(): readonly [string, number] {
		return ['alternate', 1]
	}
}

it('does not reserve a definition when a rejected fork is followed by a valid edit', async () => {
	await using host = createCoreInternalTestHost()
	expect(() => host.fork(AlternateStore, 'east')).toThrow(/does not allow fork nodes/)
	await host.add(OptionalCounterClient).commit()
	expect(host.isRunning(OptionalCounterClient)).toBe(true)
	expect(
		host.has(
			parsePluginNodeAddress({
				definition: AlternateStore.definitionAddress(),
				variant: 'fork',
				forkId: 'east',
			}),
		),
	).toBe(false)
	expect(host.has(AlternateStore)).toBe(false)

	const fresh = lowerTestReplacement(AlternateStore, class extends BasePlugin {})
	const instance = await host.start(fresh)
	expect(instance).toBeInstanceOf(fresh)
	expect(instance.ctx.pluginInfo.definitionRevision).toBe(1)
})

it('does not let a remaining fork mask removal of the selected default node', async () => {
	await using host = createCoreTestHost()
	const spare = CounterStore.fork('spare')
	await host.commit((change) => {
		change.add(CounterStore, { initialConfig: { source: 'primary' } })
		change.add(spare, { initialConfig: { source: 'spare' } })
		return change.dependencies.setDefault({ token: Counter, provider: CounterStore })
	})
	const registry = requirePluginService(getCoreTestHostContext(host))
	const provider = host.require(CounterStore)
	const update = registry.beginUpdate()
	try {
		update.dematerializeNode(CounterStore.nodeAddress(), { cascadeDependents: false })
		expect(() => update.prepare()).toThrow(/Provider default target is absent/)
	} finally {
		update.rollback()
	}
	expect(registry.getInstance(Counter)).toBe(provider)
})

it('rolls back staged rebindings before validating a later provider replacement', async () => {
	await using host = createCoreTestHost()
	const primaryAddress = CounterStore.nodeAddress()
	const otherAddress = AlternateStore.nodeAddress()
	const clients = [Dashboard.fork('east'), Dashboard.fork('west')] as const
	await host.commit((change) => {
		change.add(CounterStore, { initialConfig: { source: 'primary' } })
		change.add(AlternateStore)
		for (const consumer of clients) {
			change.add(consumer, { initialConfig: dashboardConfig('Auto') })
			change.dependencies.setOverride({ consumer, token: Counter, provider: AlternateStore })
		}
		return undefined
	})
	const registry = requirePluginService(getCoreTestHostContext(host))
	const before = registry.readCommittedDependencyAdjacency()
	const update = registry.beginUpdate()
	for (const consumer of clients)
		update.setDependencyOverride(
			consumer.nodeAddress(),
			Counter.definitionAddress(),
			primaryAddress,
		)
	const prepared = update.prepare()
	expect(registry.readCommittedDependencyAdjacency()).toBe(before)
	prepared.rollback()

	const incompatible = lowerTestReplacement(AlternateStore, class extends BasePlugin {})
	const replacing = registry.beginUpdate()
	try {
		replacing.replaceDefinition(
			AlternateStore.definitionAddress(),
			consumePluginDefinitionCandidate(incompatible),
		)
		expect(() => replacing.prepare()).toThrow(/override provider is incompatible/)
	} finally {
		replacing.rollback()
	}
	for (const consumer of clients) expect(host.require(consumer).read()[0]?.source).toBe('alternate')
	expect(registry.readCommittedDependencyAdjacency()).toBe(before)

	const accepted = registry.beginUpdate()
	for (const consumer of clients)
		accepted.setDependencyOverride(
			consumer.nodeAddress(),
			Counter.definitionAddress(),
			primaryAddress,
		)
	accepted.replaceDefinition(
		AlternateStore.definitionAddress(),
		consumePluginDefinitionCandidate(incompatible),
	)
	const result = await accepted.commit()
	if (result.ok === false) throw result.err
	for (const consumer of clients) expect(host.require(consumer).read()[0]?.source).toBe('primary')
	expect(before.required.map((edge) => edge.provider.definition)).toEqual([
		otherAddress.definition,
		otherAddress.definition,
	])
})

it('preserves both stores and an explicitly bound fork when the default changes', async () => {
	await using host = createCoreTestHost()
	const automatic = Dashboard.fork('automatic')
	const pinned = Dashboard.fork('pinned')
	await host.commit((change) => {
		change.add(CounterStore, { initialConfig: { source: 'primary' } })
		change.add(AlternateStore)
		change.dependencies.setDefault({ token: Counter, provider: CounterStore })
		change.add(automatic, { initialConfig: dashboardConfig('Automatic') })
		change.add(pinned, { initialConfig: dashboardConfig('Pinned') })
		return change.dependencies.setOverride({
			consumer: pinned,
			token: Counter,
			provider: CounterStore,
		})
	})
	const store = host.require(CounterStore)
	const alternate = host.require(AlternateStore)
	const fixed = host.require(pinned)
	const prior = host.require(automatic)
	expect(store.subscribers).toBe(4)
	const spare = CounterStore.fork('spare')
	await host.commit((change) => {
		change.add(spare, { initialConfig: { source: 'spare' } })
		return change.dependencies.setDefault({ token: Counter, provider: AlternateStore })
	})
	expect(host.require(automatic) === prior).toBe(false)
	expect(host.require(automatic).read()[0]?.source).toBe('alternate')
	expect(host.require(CounterStore)).toBe(store)
	expect(host.require(AlternateStore)).toBe(alternate)
	expect(host.require(pinned)).toBe(fixed)
	expect(store.subscribers).toBe(2)
	await host.commit((change) => {
		change.remove(spare)
		return change.dependencies.setOverride({
			consumer: pinned,
			token: Counter,
			provider: CounterStore,
		})
	})
	expect(host.require(pinned)).toBe(fixed)
})

it.each([false, true])(
	'retargets token watchers without a lifecycle change (pinned consumer = %s)',
	async (pinned) => {
		await using host = createCoreTestHost()
		await host.commit((change) => {
			change.add(CounterStore, { initialConfig: { source: 'primary' } })
			change.add(AlternateStore)
			if (pinned) {
				change.add(Dashboard, { initialConfig: dashboardConfig('Pinned') })
				change.dependencies.setOverride({
					consumer: Dashboard,
					token: Counter,
					provider: CounterStore,
				})
			}
			return change.dependencies.setDefault({ token: Counter, provider: CounterStore })
		})
		const store = host.require(CounterStore)
		const alternate = host.require(AlternateStore)
		const fixed = pinned ? host.require(Dashboard) : undefined
		const root = getCoreTestHostContext(host)
		const registry = requirePluginService(root)
		const seen: Array<BasePlugin | undefined> = []
		const cancelled: Array<BasePlugin | undefined> = []
		let unsubscribe: (() => void) | undefined
		root.effects.defer(
			registry.watchInstance(Counter, (instance) => {
				seen.push(instance)
				unsubscribe?.()
			}),
		)
		unsubscribe = registry.watchInstance(Counter, (instance) => cancelled.push(instance))

		await host.commit((change) =>
			change.dependencies.setDefault({ token: Counter, provider: AlternateStore }),
		)
		expect(registry.lastCommit?.pluginChanges.availabilityChanged).toEqual([])
		expect(seen).toEqual([store, alternate])
		await host.commit((change) => change.dependencies.clearDefault(Counter))
		expect(seen).toEqual([store, alternate, undefined])
		expect(cancelled).toEqual([store])
		expect(host.require(CounterStore)).toBe(store)
		expect(host.require(AlternateStore)).toBe(alternate)
		expect(registry.getInstance(Dashboard.nodeAddress())).toBe(fixed)
	},
)

it.each(['restart', 'replace'])(
	'ignores a transient provider selection during a %s in the same transaction',
	async (operation) => {
		await using host = createCoreTestHost()
		await host.commit((change) => {
			change.add(CounterStore, { initialConfig: { source: 'primary' } })
			change.add(AlternateStore)
			change.dependencies.setDefault({ token: Counter, provider: CounterStore })
			return change.add(Dashboard, { initialConfig: dashboardConfig('Automatic') })
		})
		const current = host.require(Dashboard)
		const alternate = host.require(AlternateStore)
		const registry = requirePluginService(getCoreTestHostContext(host))
		const update = registry.beginUpdate()
		update.setProviderDefault(Counter.definitionAddress(), AlternateStore.nodeAddress())
		if (operation === 'restart') update.restartNode(AlternateStore.nodeAddress())
		else
			update.replaceDefinition(
				AlternateStore.definitionAddress(),
				consumePluginDefinitionCandidate(AlternateStore),
			)
		update.setProviderDefault(Counter.definitionAddress(), CounterStore.nodeAddress())
		const result = await update.commit()
		if (result.ok === false) throw result.err
		expect(host.require(AlternateStore) === alternate).toBe(false)
		expect(host.require(Dashboard)).toBe(current)
		expect(current.read()[0]?.source).toBe('primary')
	},
)

@Plugin()
class CounterPair extends BasePlugin {
	constructor(
		readonly api: Counter,
		readonly store: CounterStore,
	) {
		super()
	}
}

it('projects one edge when abstract and concrete inputs select the same store', async () => {
	await using host = createCoreTestHost()
	const provider = CounterStore.nodeAddress()
	const consumer = CounterPair.nodeAddress()
	await host.commit((change) => {
		change.add(CounterStore, { initialConfig: { source: 'primary' } })
		change.dependencies.setDefault({ token: Counter, provider: CounterStore })
		return change.add(CounterPair)
	})
	const registry = requirePluginService(getCoreTestHostContext(host))
	expect(registry.resolvedDependencies(consumer)).toEqual([provider, provider])
	expect(registry.readCommittedDependencyAdjacency().required).toEqual([{ consumer, provider }])
})
