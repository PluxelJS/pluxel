import { BasePlugin, Plugin, formatPluginNodeReference } from '@pluxel/core'
import { expect, it } from 'vitest'
import { createHost, plugin } from '../src/index'

@Plugin()
class FailingStartupPlugin extends BasePlugin {
	override init(): void {
		throw new Error('startup configuration missing')
	}
}

it('logs lifecycle failures with kind, plugin reference, message and structured properties', async () => {
	await using host = await createHost({
		plugins: [plugin(FailingStartupPlugin)],
		policy: { defaultAutoStart: true },
		coreConfig: {
			logtape: ({ createRuntimeLogSink }) => ({
				sinks: {
					memory: createRuntimeLogSink({ caller: false, bufferSize: 1, flushIntervalMs: 0 }),
				},
				loggers: [
					{ category: ['pluxel', 'runtime'], sinks: ['memory'], lowestLevel: 'trace' },
					{ category: ['logtape', 'meta'], lowestLevel: null },
				],
			}),
		},
		services: [],
	})

	await host.start()
	host.ctx.logging!.flushStores()
	const address = FailingStartupPlugin.nodeAddress()
	const reference = formatPluginNodeReference(address)
	const store = host.ctx.logging!.stores.get('default')!
	const entry = store
		.tailWindow(20)
		.find((line) => line.msg.startsWith('Plugin lifecycle operation failed'))

	expect(entry).toBeDefined()
	expect(entry?.msg).toBe(
		`Plugin lifecycle operation failed (start_failed) [${reference}]: startup configuration missing`,
	)
	expect(entry?.pluginReference).toBe(reference)
	expect(entry?.props).toMatchObject({
		pluginReference: reference,
		kind: 'start_failed',
		message: 'startup configuration missing',
	})
	expect(entry?.error?.message).toBe('startup configuration missing')
})
