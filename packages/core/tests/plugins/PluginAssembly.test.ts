import { expect, it } from 'vitest'
import * as v from 'valibot'
import {
	BasePlugin,
	definePluginRef,
	parsePluginNodeAddress,
	Plugin,
	PluginPart,
	type Context,
} from '@pluxel/core'
import { consumePluginDefinitionCandidate, requirePluginService } from '@pluxel/core/internal'
import {
	createCoreInternalTestHost,
	createCoreTestHost,
	getCoreTestHostContext,
} from '@pluxel/core/internal/test'
import { lowerTestReplacement } from '@pluxel/test/unsafe'
import { validateConfigRecord } from '../../src/services/config/ops'

export abstract class Counter extends BasePlugin {
	abstract subscribe(): () => void
	abstract next(): readonly [source: string, value: number]
}

const CounterConfig = v.object({ source: v.string() })

@Plugin(Counter, { forkable: true })
export class CounterStore extends Counter {
	private readonly config = this.configs.use(CounterConfig)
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
	private readonly config = this.configs.use(TileConfig)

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
	private readonly orders = this.parts.use(CounterTile)
	private readonly refunds = this.parts.use(CounterTile)

	get region() {
		return this.parent.region
	}

	read() {
		return [this.orders.read(), this.refunds.read()]
	}
}

@Plugin({ forkable: true })
export class Dashboard extends BasePlugin {
	private readonly config = this.configs.use(DashboardConfig)
	private readonly panel = this.parts.use(CounterPanel)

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
	const east = Dashboard.nodeAddress('east')
	const west = Dashboard.nodeAddress('west')
	const primary = CounterStore.nodeAddress()
	const backup = CounterStore.nodeAddress('backup')
	await host.commit((change) => {
		change.add(primary, { initialConfig: { source: 'primary' } })
		change.add(backup, { initialConfig: { source: 'backup' } })
		change.dependencies.setDefault({ requirement: Counter, provider: CounterStore })
		change.add(east, { initialConfig: dashboardConfig('East') })
		return change.add(west, { initialConfig: dashboardConfig('West') })
	})
	const oldEast = host.require(east)
	const currentWest = host.require(west)
	expect(host.require(primary).subscribers).toBe(4)
	expect(oldEast.read()).toEqual([
		{ title: 'East orders', source: 'primary', value: 1 },
		{ title: 'East refunds', source: 'primary', value: 1 },
	])
	expect(currentWest.read()).toEqual([
		{ title: 'West orders', source: 'primary', value: 1 },
		{ title: 'West refunds', source: 'primary', value: 1 },
	])

	await host.commit((change) =>
		change.dependencies.setOverride({ consumer: east, requirement: Counter, provider: backup }),
	)
	expect(host.require(primary).subscribers).toBe(2)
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

	protected override init() {
		const counter = this.plugins.optional(DefaultCounter)
		this.connected = counter !== undefined
	}
}

it('only binds an abstract default for required dependency requests', async () => {
	await using host = createCoreTestHost()
	const client = OptionalCounterClient.nodeAddress()
	await host.commit((change) => {
		change.add(CounterStore.nodeAddress(), { initialConfig: { source: 'primary' } })
		change.dependencies.setDefault({ requirement: Counter, provider: CounterStore })
		return change.add(client)
	})
	const observer = host.require(client)
	expect(observer.connected).toBe(false)
})

@Plugin(Counter)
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
	expect(host.has(AlternateStore.nodeAddress('east'))).toBe(false)
	expect(host.has(AlternateStore)).toBe(false)

	const fresh = lowerTestReplacement(AlternateStore, class extends BasePlugin {})
	const instance = await host.start(fresh)
	expect(instance).toBeInstanceOf(fresh)
	expect(instance.ctx.pluginInfo.definitionRevision).toBe(1)
})

it('does not let a remaining fork mask removal of the selected default node', async () => {
	await using host = createCoreTestHost()
	const primary = CounterStore.nodeAddress()
	const spare = CounterStore.nodeAddress('spare')
	await host.commit((change) => {
		change.add(primary, { initialConfig: { source: 'primary' } })
		change.add(spare, { initialConfig: { source: 'spare' } })
		return change.dependencies.setDefault({ requirement: Counter, provider: CounterStore })
	})
	const registry = requirePluginService(getCoreTestHostContext(host))
	const provider = host.require(primary)
	const update = registry.beginUpdate()
	try {
		update.dematerializeNode(primary, { cascadeDependents: false })
		expect(() => update.prepare()).toThrow(/Provider default target is absent/)
	} finally {
		update.rollback()
	}
	expect(registry.getInstance(Counter)).toBe(provider)
})

it('rolls back staged rebindings before validating a later provider replacement', async () => {
	await using host = createCoreTestHost()
	const primary = CounterStore.nodeAddress()
	const other = AlternateStore.nodeAddress()
	const clients = [Dashboard.nodeAddress('east'), Dashboard.nodeAddress('west')]
	await host.commit((change) => {
		change.add(primary, { initialConfig: { source: 'primary' } })
		change.add(other)
		for (const consumer of clients) {
			change.add(consumer, { initialConfig: dashboardConfig('Auto') })
			change.dependencies.setOverride({ consumer, requirement: Counter, provider: other })
		}
		return undefined
	})
	const registry = requirePluginService(getCoreTestHostContext(host))
	const before = registry.readCommittedDependencyAdjacency()
	const update = registry.beginUpdate()
	for (const consumer of clients) update.setDependencyOverride(consumer, Counter.address(), primary)
	const prepared = update.prepare()
	expect(registry.readCommittedDependencyAdjacency()).toBe(before)
	prepared.rollback()

	const incompatible = lowerTestReplacement(AlternateStore, class extends BasePlugin {})
	const replacing = registry.beginUpdate()
	try {
		replacing.replaceDefinition(
			AlternateStore.address(),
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
		accepted.setDependencyOverride(consumer, Counter.address(), primary)
	accepted.replaceDefinition(
		AlternateStore.address(),
		consumePluginDefinitionCandidate(incompatible),
	)
	const result = await accepted.commit()
	if (result.ok === false) throw result.err
	for (const consumer of clients) expect(host.require(consumer).read()[0]?.source).toBe('primary')
	expect(before.required.map((edge) => edge.provider.definition)).toEqual([
		other.definition,
		other.definition,
	])
})

it('preserves both stores and an explicitly bound fork when the default changes', async () => {
	await using host = createCoreTestHost()
	const primary = CounterStore.nodeAddress()
	const other = AlternateStore.nodeAddress()
	const automatic = Dashboard.nodeAddress('automatic')
	const pinned = Dashboard.nodeAddress('pinned')
	await host.commit((change) => {
		change.add(primary, { initialConfig: { source: 'primary' } })
		change.add(other)
		change.dependencies.setDefault({ requirement: Counter, provider: CounterStore })
		change.add(automatic, { initialConfig: dashboardConfig('Automatic') })
		change.add(pinned, { initialConfig: dashboardConfig('Pinned') })
		return change.dependencies.setOverride({
			consumer: pinned,
			requirement: Counter,
			provider: primary,
		})
	})
	const store = host.require(primary)
	const alternate = host.require(other)
	const fixed = host.require(pinned)
	const prior = host.require(automatic)
	expect(store.subscribers).toBe(4)
	const spare = CounterStore.nodeAddress('spare')
	await host.commit((change) => {
		change.add(spare, { initialConfig: { source: 'spare' } })
		return change.dependencies.setDefault({ requirement: Counter, provider: AlternateStore })
	})
	expect(host.require(automatic) === prior).toBe(false)
	expect(host.require(automatic).read()[0]?.source).toBe('alternate')
	expect(host.require(primary)).toBe(store)
	expect(host.require(other)).toBe(alternate)
	expect(host.require(pinned)).toBe(fixed)
	expect(store.subscribers).toBe(2)
	await host.commit((change) => {
		change.remove(spare)
		return change.dependencies.setOverride({
			consumer: pinned,
			requirement: Counter,
			provider: primary,
		})
	})
	expect(host.require(pinned)).toBe(fixed)
})

it.each([false, true])(
	'retargets token watchers without a lifecycle change (pinned consumer = %s)',
	async (pinned) => {
		await using host = createCoreTestHost()
		const primary = CounterStore.nodeAddress()
		const other = AlternateStore.nodeAddress()
		const client = Dashboard.nodeAddress()
		await host.commit((change) => {
			change.add(primary, { initialConfig: { source: 'primary' } })
			change.add(other)
			if (pinned) {
				change.add(client, { initialConfig: dashboardConfig('Pinned') })
				change.dependencies.setOverride({
					consumer: client,
					requirement: Counter,
					provider: primary,
				})
			}
			return change.dependencies.setDefault({ requirement: Counter, provider: CounterStore })
		})
		const store = host.require(primary)
		const alternate = host.require(other)
		const fixed = pinned ? host.require(client) : undefined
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
			change.dependencies.setDefault({ requirement: Counter, provider: AlternateStore }),
		)
		expect(registry.lastCommit?.pluginChanges.availabilityChanged).toEqual([])
		expect(seen).toEqual([store, alternate])
		await host.commit((change) => change.dependencies.clearDefault(Counter))
		expect(seen).toEqual([store, alternate, undefined])
		expect(cancelled).toEqual([store])
		expect(host.require(primary)).toBe(store)
		expect(host.require(other)).toBe(alternate)
		expect(registry.getInstance(client)).toBe(fixed)
	},
)

it.each(['restart', 'replace'])(
	'ignores a transient provider selection during a %s in the same transaction',
	async (operation) => {
		await using host = createCoreTestHost()
		const primary = CounterStore.nodeAddress()
		const other = AlternateStore.nodeAddress()
		const client = Dashboard.nodeAddress()
		await host.commit((change) => {
			change.add(primary, { initialConfig: { source: 'primary' } })
			change.add(other)
			change.dependencies.setDefault({ requirement: Counter, provider: CounterStore })
			return change.add(client, { initialConfig: dashboardConfig('Automatic') })
		})
		const current = host.require(client)
		const alternate = host.require(other)
		const registry = requirePluginService(getCoreTestHostContext(host))
		const update = registry.beginUpdate()
		update.setProviderDefault(Counter.address(), other)
		if (operation === 'restart') update.restartNode(other)
		else
			update.replaceDefinition(
				AlternateStore.address(),
				consumePluginDefinitionCandidate(AlternateStore),
			)
		update.setProviderDefault(Counter.address(), primary)
		const result = await update.commit()
		if (result.ok === false) throw result.err
		expect(host.require(other) === alternate).toBe(false)
		expect(host.require(client)).toBe(current)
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
		change.add(provider, { initialConfig: { source: 'primary' } })
		change.dependencies.setDefault({ requirement: Counter, provider: CounterStore })
		return change.add(consumer)
	})
	const registry = requirePluginService(getCoreTestHostContext(host))
	const selected = parsePluginNodeAddress(provider)
	expect(registry.resolvedDependencies(consumer)).toEqual([selected, selected])
	expect(registry.readCommittedDependencyAdjacency().required).toEqual([
		{ consumer: parsePluginNodeAddress(consumer), provider: selected },
	])
})
