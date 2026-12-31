import assert from 'node:assert/strict'
import type { BindableChannel } from '../src/services/events/EventChannel'
import { createCoreContextHost } from '@pluxel/core/host'
import { CALLER_CONTEXT_BIND } from '@pluxel/core/internal'
import { Bench } from 'tinybench'

declare module '@pluxel/core' {
	interface Events {
		'bench:message': [value: number]
	}
}

const host = createCoreContextHost()
const root = host.createRoot()
const owners = Array.from({ length: 16 }, (_, i) => host.createScope(root, `owner-${i}`))
const owner = owners[0]!
const bus = owner.events.bus
const batch = 10_000
const bench = new Bench({ time: 600, iterations: 16, warmupTime: 150, throws: true })
let total = 0

function measure(name: string, expected: number, run: () => void | Promise<void>) {
	bench.add(name, run, {
		beforeEach() {
			total = 0
		},
		afterEach() {
			assert.equal(total, expected)
		},
	})
}

try {
	const payload = { value: 1 }
	const add = (message: typeof payload) => {
		total += message.value
	}
	const addTwice = (message: typeof payload) => {
		total += 2 * message.value
	}
	for (const count of [0, 1, 2, 8, 64]) {
		const provider = { changed: owner.events.channel<readonly [typeof payload]>() }
		provider.changed.maxListeners = 0
		for (let i = 0; i < count; i++) provider.changed.on(i % 2 === 0 ? add : addTwice)
		const expected = batch * (2 * count + Math.floor(count / 2))
		measure(`provider.changed.emit (${count} listeners)`, expected, () => {
			let invoked = 0
			for (let i = 0; i < batch; i++) invoked += provider.changed.emit(payload)
			total += invoked
		})
	}

	// An adapter publishes the raw update before the specific message, to the bot and its provider.
	const update = { message: payload }
	const bot = { id: 1 }
	const signal = new AbortController().signal
	for (const listener of ['empty', 'sync', 'async'] as const) {
		const local = owner.events.group((channel) => ({
			update: channel<readonly [typeof update, AbortSignal]>(),
			message: channel<readonly [typeof payload, typeof update, AbortSignal]>(),
		}))
		const aggregate = owner.events.group((channel) => ({
			update: channel<readonly [typeof bot, typeof update, AbortSignal]>(),
			message: channel<readonly [typeof bot, typeof payload, typeof update, AbortSignal]>(),
		}))
		if (listener === 'sync') aggregate.message.on((_bot, message) => add(message))
		if (listener === 'async') aggregate.message.on(async (_bot, message) => add(message))
		measure(`two-stage named update (${listener})`, listener === 'empty' ? 0 : batch, async () => {
			for (let i = 0; i < batch; i++) {
				await Promise.all([
					local.update.emitSettled(update, signal),
					aggregate.update.emitSettled(bot, update, signal),
				])
				await Promise.all([
					local.message.emitSettled(payload, update, signal),
					aggregate.message.emitSettled(bot, payload, update, signal),
				])
			}
		})
	}

	const shared = root.events.channel<readonly [typeof payload]>() as BindableChannel<
		readonly [typeof payload]
	>
	const views = owners.map((caller) => shared[CALLER_CONTEXT_BIND](caller))
	views[0]!.on(add)
	measure('named channel through 16 caller views', batch, () => {
		for (let i = 0; i < batch; i++) views[i % views.length]!.emit(payload)
	})

	root.events.bus.on('bench:message', (value) => {
		total += value
	})
	root.events.bus.on('bench:message', (value) => {
		total += value
	})

	measure('ctx.events.bus.emit', batch * 2, () => {
		for (let i = 0; i < batch; i++) owner.events.bus.emit('bench:message', 1)
	})
	measure('cached events.bus.emit', batch * 2, () => {
		for (let i = 0; i < batch; i++) bus.emit('bench:message', 1)
	})
	measure('emit from 16 owners', batch * 2, () => {
		for (let i = 0; i < batch; i++) owners[i % owners.length]!.events.bus.emit('bench:message', 1)
	})
	measure('create unused scope', batch, () => {
		for (let i = 0; i < batch; i++) {
			if (host.createScope(root, 'fresh').root === root) total++
		}
	})
	measure('create scope and emit', batch * 2, () => {
		for (let i = 0; i < batch; i++)
			host.createScope(root, 'fresh').events.bus.emit('bench:message', 1)
	})
	await bench.run()
	console.table(
		bench.tasks.map(({ name, result }) => {
			if (result.state !== 'completed')
				throw new Error(`Benchmark ${name} ended as ${result.state}`)
			return {
				name,
				'ns/op': (1e9 / (result.throughput.mean * batch)).toFixed(2),
				'RME %': result.throughput.rme.toFixed(2),
				samples: result.latency.samplesCount,
			}
		}),
	)
} finally {
	await owner.effects.dispose()
	await root.effects.dispose()
}
