import {
	BasePlugin,
	PLUXEL_SPEC,
	Plugin,
	parsePluginNodeAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import { PLUGIN_LOWERING_ABI_VERSION, __setPluginConfig } from '@pluxel/core/toolchain'
import { plugin, createHost } from '../../src/index'
import { createScriptScope } from '../../src/agent-runtime'
import { lowerHostReplacement } from '../support/test-replacement'
import { expect, it } from 'vitest'

let generation = 0
@Plugin()
class Counter extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
	readonly generation = ++generation
	count = 0
}

it('borrows the same root and closes its admission with the shared script scope', async () => {
	await using host = await createHost({
		plugins: [plugin(Counter)],
	})
	await host.start()
	const scope = createScriptScope({ ctx: host.ctx })
	const sdk = scope.sdk
	const select = sdk.plugin
	const counter = select(Counter)
	expect(counter.address).toEqual(Counter.nodeAddress())
	const erasedAddress: PluginNodeAddress = Counter.nodeAddress()
	expect('instance' in select(erasedAddress)).toBe(false)
	await expect(select(erasedAddress).config.get()).rejects.toMatchObject({
		details: { code: 'config_not_found' },
	})
	expect(sdk.ctx.logging).toBeUndefined()
	const { start, status, instance } = counter
	await start()
	const borrowed = await instance()
	const first = borrowed.instance
	const firstGeneration = first.generation
	first.count = 4
	expect(sdk.ctx).toBe(sdk.ctx)
	expect(Reflect.ownKeys(sdk.ctx)).toContain('logger')
	await scope.dispose()
	await expect(status()).rejects.toMatchObject({
		details: { code: 'scope_closed' },
	})
	await expect(instance()).rejects.toMatchObject({
		details: { code: 'scope_closed' },
	})
	expect(() => first.count).toThrow(expect.objectContaining({ code: 'scope_closed' }))
	expect(() => select(Counter)).toThrow(expect.objectContaining({ code: 'scope_closed' }))
	expect(() => sdk.ctx).toThrow(expect.objectContaining({ code: 'scope_closed' }))
	const next = createScriptScope({ ctx: host.ctx })
	try {
		const nextSdk = next.sdk
		const nextCounter = nextSdk.plugin(Counter)
		const nextBorrowed = await nextCounter.instance()
		const current = nextBorrowed.instance
		expect(current.count).toBe(4)
		expect(current.generation).toBe(firstGeneration)
		const { restart } = nextCounter
		await restart()
		const replaced = await nextCounter.instance()
		expect(replaced.instance.generation).not.toBe(firstGeneration)
	} finally {
		await next.dispose()
	}
})

it('resolves existing typed forks', async () => {
	await using host = await createHost({
		plugins: [plugin(Counter)],
	})
	await host.start()
	const scope = createScriptScope({ ctx: host.ctx })
	try {
		const sdk = scope.sdk
		expect(await host.forks.ensure(Counter.fork('east'))).toMatchObject({ ok: true })
		const counter = sdk.plugin(Counter.fork('east'))
		expect(counter.address).toEqual(Counter.fork('east').nodeAddress())
		await counter.start()
		const borrowed = await counter.instance()
		expect(borrowed.instance).toBeInstanceOf(Counter)
		const status = await counter.status()
		expect(status).toMatchObject({
			lifecycleState: 'running',
		})
	} finally {
		await scope.dispose()
	}
})

const replaceableSchema = {
	'~standard': {
		version: 1 as const,
		vendor: 'agent-source-test',
		types: undefined as { input: { count?: number }; output: { count: number } } | undefined,
		validate: () => ({ value: { count: 2 } }),
	},
}

@Plugin()
class Replaceable extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { config: replaceableSchema } as const
	readonly config = this.$use.config(replaceableSchema)
	value() {
		return this.config
	}
}
it('rejects an imported constructor superseded by the actual catalog', async () => {
	await using host = await createHost({
		plugins: [plugin(Replaceable), plugin(Counter, { autoStart: true })],
	})
	await host.start()
	const scope = createScriptScope({ ctx: host.ctx })
	try {
		const sdk = scope.sdk
		const selected = sdk.plugin(Replaceable)
		const { start, stop, status, restart, instance } = selected
		const reselected = sdk.plugin(Replaceable)
		const { get, validate, patch, reset } = selected.config
		const initialConfig = await get()
		expect(initialConfig).toMatchObject({ config: { count: 2 } })
		await start()
		const { instance: old } = await instance()
		const value = old.value.bind(old)
		expect(value()).toMatchObject({ count: 2 })
		const counter = sdk.plugin(Counter)
		const retained = await counter.instance()
		class ReplacementImpl extends Replaceable {
			static override readonly [PLUXEL_SPEC] = { config: replaceableSchema } as const
		}
		const Replacement = lowerHostReplacement(Replaceable, ReplacementImpl)
		__setPluginConfig(Replacement, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			fieldName: 'config',
			schema: replaceableSchema,
		})
		await host.updateCatalog([Replacement, Counter])
		expect(value).toThrow('Plugin owner stopped')
		expect(() => old.config).toThrow('Plugin owner stopped')
		const currentCounter = await counter.instance()
		expect(currentCounter.instance).toBe(retained.instance)
		for (const operation of [
			status,
			start,
			stop,
			restart,
			instance,
			get,
			() => validate({ set: { count: 3 } }),
			() => patch({ set: { count: 3 } }),
			reset,
			reselected.instance,
			reselected.config.get,
			() => reselected.config.patch({ set: { count: 3 } }),
		])
			await expect(operation()).rejects.toMatchObject({
				details: { code: 'stale_target' },
			})
		await expect(sdk.plugin(Replaceable).instance()).rejects.toMatchObject({
			details: { code: 'stale_target' },
		})
		const current = await sdk.plugin(Replaceable.nodeAddress()).status()
		expect(current).toMatchObject({
			lifecycleState: 'running',
		})
	} finally {
		await scope.dispose()
	}
})

it('selects package subpath addresses on the Script governance entry', async () => {
	await using host = await createHost({ plugins: [] })
	await host.start()
	const address = {
		definition: {
			entry: { kind: 'package-subpath', packageName: '@example/services', subpath: './plugins' },
			exportName: 'AdminPlugin',
		},
		variant: 'default',
	}
	await using scope = createScriptScope({ ctx: host.ctx })
	await expect(scope.sdk.plugin(parsePluginNodeAddress(address)).status()).resolves.toBeNull()
})
