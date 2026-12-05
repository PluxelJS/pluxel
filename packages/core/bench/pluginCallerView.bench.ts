import assert from 'node:assert/strict'
import { BasePlugin, Plugin, type PluginDefinitionAddress } from '@pluxel/core'
import { consumePluginDefinitionCandidate, requirePluginService } from '@pluxel/core/internal'
import { createCoreInternalTestContext } from '@pluxel/core/internal/test'
import { __definePluginRef, __setPluginDefinition } from '@pluxel/core/toolchain'
import { Bench } from 'tinybench'

const numberFromEnv = (key: string, fallback: number): number => {
	const parsed = Number(process.env[key])
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

const timeMs = numberFromEnv('PLUXEL_CALLER_BENCH_TIME_MS', 750)
const warmupTimeMs = numberFromEnv('PLUXEL_CALLER_BENCH_WARMUP_MS', 250)
const syncBatch = Math.floor(numberFromEnv('PLUXEL_CALLER_BENCH_SYNC_BATCH', 1_000))
const asyncBatch = Math.floor(numberFromEnv('PLUXEL_CALLER_BENCH_ASYNC_BATCH', 100))

const providerDefinition = Object.freeze({
	entry: Object.freeze({
		kind: 'source-entry' as const,
		sourceSpace: 'app',
		path: 'core-bench/plugin-caller-view/provider',
	}),
	exportName: 'CallerViewBenchProvider',
}) satisfies PluginDefinitionAddress

const consumerDefinition = Object.freeze({
	entry: Object.freeze({
		kind: 'source-entry' as const,
		sourceSpace: 'app',
		path: 'core-bench/plugin-caller-view/consumer',
	}),
	exportName: 'CallerViewBenchConsumer',
}) satisfies PluginDefinitionAddress

// The benchmark uses the imperative marker because Node's strip-only runner cannot parse decorators.
// oxlint-disable-next-line pluxel/plugin-base-class-requires-plugin-registration
class CallerViewBenchProvider extends BasePlugin {
	value = 1
	readonly events = this.ctx.events.group((channel) => ({
		changed: channel<readonly [value: number]>(),
		closed: channel<readonly []>(),
	}))
	readonly changed = this.events.changed
	readonly closed = this.events.closed

	get eventsByGetter() {
		return { changed: this.changed, closed: this.closed }
	}

	read(): number {
		return this.value
	}

	async readAsync(): Promise<number> {
		await Promise.resolve()
		return this.value
	}
}

// oxlint-disable-next-line pluxel/plugin-base-class-requires-plugin-registration
class CallerViewBenchConsumer extends BasePlugin {
	readonly provider: CallerViewBenchProvider

	constructor(provider: CallerViewBenchProvider) {
		super()
		this.provider = provider
	}
}

Plugin()(CallerViewBenchProvider)
Plugin()(CallerViewBenchConsumer)
__setPluginDefinition(CallerViewBenchProvider, {
	abiVersion: 3,
	kind: 'plugin',
	definition: providerDefinition,
})
__setPluginDefinition(CallerViewBenchConsumer, {
	abiVersion: 3,
	kind: 'plugin',
	definition: consumerDefinition,
	constructorRequires: [providerDefinition],
	optional: [providerDefinition],
})
const providerRef = __definePluginRef<CallerViewBenchProvider>({
	abiVersion: 3,
	definition: providerDefinition,
})

const benchmarkContext = createCoreInternalTestContext({ name: 'caller-view-benchmark' })
const ctx = benchmarkContext.ctx
const registry = requirePluginService(ctx)
const update = registry.beginUpdate({ reason: 'core-caller-view-benchmark' })
update.materializeNode(
	CallerViewBenchProvider.nodeAddress(),
	consumePluginDefinitionCandidate(CallerViewBenchProvider),
)
update.materializeNode(
	CallerViewBenchConsumer.nodeAddress(),
	consumePluginDefinitionCandidate(CallerViewBenchConsumer),
)
const committed = await update.commit()
if (committed.ok === false) throw committed.err

const raw = registry.getInstance(CallerViewBenchProvider.nodeAddress()) as CallerViewBenchProvider
const consumer = registry.getInstance(
	CallerViewBenchConsumer.nodeAddress(),
) as CallerViewBenchConsumer
const facade = consumer.provider
const rawBoundRead = raw.read.bind(raw)
const cachedFacadeRead = facade.read
const optionalFacade = registry.resolvePluginRef(providerRef, consumer.ctx)
if (optionalFacade !== facade) {
	throw new Error('Required and optional edges did not reuse the stable caller facade')
}

// This benchmark has one live consumer-generation -> provider-generation edge. Required
// constructor injection and optional lookup are two access paths to that same edge, so identity
// de-duplication gives the number of live facade objects without exposing a production debug API.
const generationEdges = [{ consumer: consumer.ctx, provider: raw }] as const
const uniqueLiveViews = new Set([facade, optionalFacade]).size
const viewsPerEdge = uniqueLiveViews / generationEdges.length
if (uniqueLiveViews !== 1 || viewsPerEdge !== 1) {
	throw new Error('One generation edge must retain exactly one caller facade')
}

let sink = 0
const bench = new Bench({ time: timeMs, warmupTime: warmupTimeMs })
const channel = facade.changed
const events = facade.events
assert.equal(events.changed, channel)
let delivered = 0
channel.on((value) => {
	delivered += value
})
const checkChannel = {
	beforeEach() {
		delivered = 0
	},
	afterEach() {
		assert.equal(delivered, syncBatch)
	},
}
bench.add(
	'provider channel emit',
	() => {
		for (let i = 0; i < syncBatch; i++) raw.changed.emit(1)
	},
	checkChannel,
)
bench.add(
	'injected channel emit',
	() => {
		for (let i = 0; i < syncBatch; i++) facade.changed.emit(1)
	},
	checkChannel,
)
bench.add(
	'cached injected channel emit',
	() => {
		for (let i = 0; i < syncBatch; i++) channel.emit(1)
	},
	checkChannel,
)
bench.add(
	'provider grouped emit',
	() => {
		for (let i = 0; i < syncBatch; i++) raw.events.changed.emit(1)
	},
	checkChannel,
)
bench.add(
	'injected grouped emit',
	() => {
		for (let i = 0; i < syncBatch; i++) facade.events.changed.emit(1)
	},
	checkChannel,
)
bench.add(
	'cached injected group emit',
	() => {
		for (let i = 0; i < syncBatch; i++) events.changed.emit(1)
	},
	checkChannel,
)
bench.add(
	'provider grouping getter emit',
	() => {
		for (let i = 0; i < syncBatch; i++) raw.eventsByGetter.changed.emit(1)
	},
	checkChannel,
)
bench.add(
	'injected grouping getter emit',
	() => {
		for (let i = 0; i < syncBatch; i++) facade.eventsByGetter.changed.emit(1)
	},
	checkChannel,
)
bench.add('raw property read', () => {
	for (let i = 0; i < syncBatch; i++) sink += raw.value
})
bench.add('caller facade property read', () => {
	for (let i = 0; i < syncBatch; i++) sink += facade.value
})
bench.add('raw method call', () => {
	for (let i = 0; i < syncBatch; i++) sink += raw.read()
})
bench.add('caller facade method call', () => {
	for (let i = 0; i < syncBatch; i++) sink += facade.read()
})
bench.add('raw cached method call', () => {
	for (let i = 0; i < syncBatch; i++) sink += rawBoundRead()
})
bench.add('caller facade cached method call', () => {
	for (let i = 0; i < syncBatch; i++) sink += cachedFacadeRead()
})
bench.add('raw async method call', async () => {
	for (let i = 0; i < asyncBatch; i++) sink += await raw.readAsync()
})
bench.add('caller facade async method call', async () => {
	for (let i = 0; i < asyncBatch; i++) sink += await facade.readAsync()
})

try {
	await bench.run()

	const latencyUs = (name: string, batch: number): number => {
		const task = bench.tasks.find((candidate) => candidate.name === name)
		if (!task || task.result.state !== 'completed') {
			throw new Error(`Caller-view benchmark task did not complete: ${name}`)
		}
		return (task.result.latency.mean * 1_000) / batch
	}
	const rows = [
		{
			path: 'named channel emit',
			raw: latencyUs('provider channel emit', syncBatch),
			facade: latencyUs('injected channel emit', syncBatch),
		},
		{
			path: 'cached named channel emit',
			raw: latencyUs('provider channel emit', syncBatch),
			facade: latencyUs('cached injected channel emit', syncBatch),
		},
		{
			path: 'grouped channel emit',
			raw: latencyUs('provider grouped emit', syncBatch),
			facade: latencyUs('injected grouped emit', syncBatch),
		},
		{
			path: 'cached group, member emit',
			raw: latencyUs('provider grouped emit', syncBatch),
			facade: latencyUs('cached injected group emit', syncBatch),
		},
		{
			path: 'grouping getter, member emit',
			raw: latencyUs('provider grouping getter emit', syncBatch),
			facade: latencyUs('injected grouping getter emit', syncBatch),
		},
		{
			path: 'property read',
			raw: latencyUs('raw property read', syncBatch),
			facade: latencyUs('caller facade property read', syncBatch),
		},
		{
			path: 'method call',
			raw: latencyUs('raw method call', syncBatch),
			facade: latencyUs('caller facade method call', syncBatch),
		},
		{
			path: 'cached method call',
			raw: latencyUs('raw cached method call', syncBatch),
			facade: latencyUs('caller facade cached method call', syncBatch),
		},
		{
			path: 'async method call',
			raw: latencyUs('raw async method call', asyncBatch),
			facade: latencyUs('caller facade async method call', asyncBatch),
		},
	].map((row) => ({
		Path: row.path,
		'Raw us/op': row.raw.toFixed(3),
		'Facade us/op': row.facade.toFixed(3),
		'Overhead ratio': `${(row.facade / row.raw).toFixed(2)}x`,
		'Overhead us/op': (row.facade - row.raw).toFixed(3),
	}))

	console.table(rows)
	console.table([
		{
			'Generation edges': generationEdges.length,
			'Unique live views': uniqueLiveViews,
			'Views / edge': viewsPerEdge.toFixed(2),
			'Required === optional': optionalFacade === facade,
		},
	])
	console.log(`Caller-view benchmark sink: ${sink}`)
} finally {
	const shutdown = registry.beginUpdate({ reason: 'core-caller-view-benchmark-shutdown' })
	shutdown.dematerializeNode(CallerViewBenchProvider.nodeAddress())
	await shutdown.commit()
	await benchmarkContext.dispose()
}
