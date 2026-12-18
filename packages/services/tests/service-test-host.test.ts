import { inlineSecret, plugin } from '@pluxel/host'
import { parseDeploymentDocument } from '@pluxel/host/internal'
import { ElysiaApp, elysia } from '@pluxel/services/elysia'
import { pluginDefinitionIndexKey, parsePluginNodeAddress, BasePlugin, Plugin } from '@pluxel/core'
import { createPluginControlReference } from '@pluxel/core/internal/control-reference'
import { createServiceInternalTestHost } from '@pluxel/services/internal/test'
import { createTestHost } from '@pluxel/test'
import { lowerTestReplacement } from '@pluxel/test/unsafe'
import { describe, expect, it, vi } from 'vitest'
import * as v from 'valibot'
import { requireHostDocuments } from '@pluxel/core/internal'

@Plugin({ displayName: 'Public test host fixture' })
class PublicFixture extends BasePlugin {}

@Plugin({ displayName: 'HTTP-only test composition' })
class HttpOnlyFixture extends BasePlugin {
	protected override init(): void {
		this.ctx.service(ElysiaApp).get('/test-composition', () => 'http-only')
	}
}

@Plugin({ displayName: 'Supporting catalog fixture' })
class SupportingFixture extends BasePlugin {}

@Plugin({ displayName: 'Required dependency' })
class RequiredDependency extends BasePlugin {}

@Plugin({ displayName: 'Dependency consumer' })
class DependencyConsumer extends BasePlugin {
	constructor(readonly dependency: RequiredDependency) {
		super()
	}
}

@Plugin({ displayName: 'Forkable fixture' })
class ForkableFixture extends BasePlugin {
	static readonly forkable = true
}

@Plugin()
class ForkConsumer extends BasePlugin {
	constructor(readonly dependency: ForkableFixture) {
		super()
	}
}

@Plugin({ displayName: 'Replacement v1' })
class ReplacementV1 extends BasePlugin {
	readonly version: number = 1
}

const rollbackCleanup = vi.fn()

@Plugin({ displayName: 'Rollback fixture' })
class RollbackFixture extends BasePlugin {
	protected override init(): void {
		this.ctx.effects.defer(rollbackCleanup)
		throw new Error('expected public host rollback')
	}
}

const SeedConfig = v.object({
	text: v.pipe(
		v.string(),
		v.transform((value) => value.trim()),
	),
	fallback: v.optional(v.string(), 'default'),
})
@Plugin()
class SeedFixture extends BasePlugin {
	declare static readonly $spec: typeof SeedConfig
	readonly config = this.$use.config(SeedConfig)
}

describe('service test host', () => {
	it('injects read-only Vault records through the public test host with Plugin node isolation', async () => {
		await using host = await createTestHost({
			coreConfig: { vault: { backend: 'bindings' } },
			plugins: [
				plugin(ForkableFixture, { vault: { primary: inlineSecret({ token: 'test-token' }) } }),
			],
		})
		const [owner, fork] = await host.start([ForkableFixture, ForkableFixture.fork('east')])
		expect(await owner.ctx.vault.kv().get('primary')).toMatchObject({
			exists: true,
			value: { token: 'test-token' },
			source: 'code',
			writable: false,
		})
		expect(await fork.ctx.vault.kv().get('primary')).toMatchObject({ exists: false })
		await expect(owner.ctx.vault.kv().set('primary', {})).rejects.toMatchObject({
			code: 'read_only',
		})
	})

	it('requires source implementation evidence rather than generated or portable addresses', async () => {
		await using host = await createTestHost()
		const source = ForkableFixture.fork('east')
		const generated = createPluginControlReference({
			format: 3,
			forkable: true,
			definition: ForkableFixture.definitionAddress(),
			contracts: { config: null, instance: `sha256:${'a'.repeat(64)}` },
		})
		for (const target of [
			generated,
			generated.nodeAddress(),
			ForkableFixture.nodeAddress(),
			parsePluginNodeAddress(source.nodeAddress()),
			JSON.parse(JSON.stringify(source.nodeAddress())),
		]) {
			await expect(host.start(target as never)).rejects.toThrow(/Plugin class|source|fork|target/i)
		}
		expect(host.isRunning(source)).toBe(false)
		const instance = await host.start(source)
		expect(instance.constructor).toBe(ForkableFixture)
	})

	it('accepts repeated equal fork overrides while rejecting different implementation evidence', async () => {
		await using host = await createTestHost()
		await host.commit((change) => {
			change.start([ForkableFixture, ForkableFixture.fork('east'), ForkConsumer])
			for (let index = 0; index < 2; index++) {
				change.dependencies.setOverride({
					consumer: ForkConsumer,
					token: ForkableFixture,
					provider: ForkableFixture.fork('east'),
				})
			}
		})
		expect(host.require(ForkConsumer).dependency.ctx.pluginInfo.nodeAddress).toEqual(
			parsePluginNodeAddress(ForkableFixture.fork('east').nodeAddress()),
		)
		class Replacement extends ForkableFixture {}
		const ForkableReplacement = lowerTestReplacement(ForkableFixture, Replacement, {
			forkable: true,
		})
		await expect(
			host.commit((change) => {
				change.dependencies.setOverride({
					consumer: ForkConsumer,
					token: ForkableFixture,
					provider: ForkableFixture.fork('east'),
				})
				change.dependencies.setOverride({
					consumer: ForkConsumer,
					token: ForkableFixture,
					provider: ForkableReplacement.fork('east'),
				})
			}),
		).rejects.toThrow(/Conflicting dependencies.setOverride/)
	})

	it('persists initialConfig as raw input while publishing normalized config and schema defaults', async () => {
		await using host = await createServiceInternalTestHost({ services: [] })
		const instance = await host.start(SeedFixture, {
			initialConfig: { text: ' seeded ' },
		})
		expect(instance.config).toEqual({ text: 'seeded', fallback: 'default' })
		const saved = await requireHostDocuments(host.ctx, 'deployment').getText('pluxel.yaml')
		expect(parseDeploymentDocument(saved!)).toMatchObject({
			records: [{ owner: SeedFixture.nodeAddress(), config: { text: ' seeded ' } }],
		})
	})

	it('uses the explicit service list without adding default services and fails fast on missing drivers', async () => {
		await using bare = await createTestHost({ services: [] })
		await bare.start(PublicFixture)
		expect(bare.isRunning(PublicFixture)).toBe(true)
		expect(() => bare.commands.snapshot()).toThrow(/\[pluxel\/test\].*commands/i)
		await expect(bare.http.fetch('/probe')).rejects.toThrow(/\[pluxel\/test\].*elysia/i)

		await using httpOnly = await createTestHost({ services: [elysia()] })
		await httpOnly.start(HttpOnlyFixture)
		const response = await httpOnly.http.fetch(new URL('/test-composition', httpOnly.http.origin))
		expect(await response.text()).toBe('http-only')
		expect(() => httpOnly.commands.snapshot()).toThrow(/\[pluxel\/test\].*commands/i)

		await using workbenchNoHttp = await createTestHost({ workbench: true, services: [] })
		await workbenchNoHttp.start(PublicFixture)
		expect(workbenchNoHttp.isRunning(PublicFixture)).toBe(true)
		await expect(workbenchNoHttp.http.fetch('/probe')).rejects.toThrow(/\[pluxel\/test\].*elysia/i)
	})

	it('rejects autoStart: true and policy.defaultAutoStart: true honestly instead of silently dropping them', async () => {
		await expect(
			createTestHost({ plugins: [plugin(PublicFixture, { autoStart: true })] }),
		).rejects.toThrow(/\[pluxel\/test\].*autoStart/)
		await expect(
			createTestHost({
				plugins: [ForkableFixture, plugin(ForkableFixture.fork('east'), { autoStart: true })],
			}),
		).rejects.toThrow(/\[pluxel\/test\].*autoStart/)
		await expect(
			createTestHost({
				policy: { defaultAutoStart: true },
				plugins: [PublicFixture],
			}),
		).rejects.toThrow(/\[pluxel\/test\].*defaultAutoStart/)
	})

	it('accepts bare plugin constructors and bare forks in options.plugins without auto-starting them', async () => {
		await using host = await createTestHost({
			plugins: [PublicFixture, ForkableFixture, ForkableFixture.fork('east')],
		})
		expect(host.isRunning(PublicFixture)).toBe(false)
		expect(host.isRunning(ForkableFixture)).toBe(false)
		expect(host.isRunning(ForkableFixture.fork('east'))).toBe(false)
		const [pub, fork] = await host.start([PublicFixture, ForkableFixture.fork('east')])
		expect(pub).toBeInstanceOf(PublicFixture)
		expect(fork).toBeInstanceOf(ForkableFixture)
	})

	it('starts a typed dependency closure without exposing root authority', async () => {
		await using host = await createTestHost()
		expect('ctx' in host).toBe(false)

		const consumer = await host.start(DependencyConsumer, {
			catalog: [RequiredDependency],
		})
		expect(consumer).toBeInstanceOf(DependencyConsumer)
		expect(consumer.dependency).toBeInstanceOf(RequiredDependency)
		expect(host.require(DependencyConsumer)).toBe(consumer)
		expect(host.isRunning(RequiredDependency)).toBe(true)
	})

	it('stops and restarts immediately without changing durable auto-start policy', async () => {
		await using host = await createServiceInternalTestHost({ services: [] })

		const first = await host.start(PublicFixture)
		expect(host.stateStore.snapshot().autoStart).toEqual([])
		await host.stop(PublicFixture)
		expect(host.isRunning(PublicFixture)).toBe(false)
		const second = await host.start(PublicFixture)
		expect(second).not.toBe(first)
		const third = await host.restart(PublicFixture)
		expect(third).not.toBe(second)
		expect(host.stateStore.snapshot().autoStart).toEqual([])
	})

	it('rejects an implicit catalog change on an already-running high-frequency start', async () => {
		await using host = await createServiceInternalTestHost({ services: [] })

		await host.start(PublicFixture)
		await expect(host.start(PublicFixture, { catalog: [SupportingFixture] })).rejects.toThrow(
			/already-running.*host\.commit/i,
		)
		const key = pluginDefinitionIndexKey(host.coordinator.catalogSnapshot().entries[0]!.address)
		expect(
			host.coordinator
				.catalogSnapshot()
				.byDefinition.has(pluginDefinitionIndexKey(SupportingFixture.definitionAddress())),
		).toBe(false)
		expect(host.coordinator.catalogSnapshot().byDefinition.has(key)).toBe(true)
		expect(host.coordinator.catalogSnapshot().entries).toHaveLength(1)
	})

	it('enforces synchronous callback-scoped drafts', async () => {
		await using host = await createTestHost()
		let escaped: Parameters<Parameters<typeof host.commit>[0]>[0] | undefined

		await expect(host.commit((): undefined => undefined)).rejects.toThrow(/at least one change/i)
		await expect(
			host.commit((async (change: Parameters<Parameters<typeof host.commit>[0]>[0]) => {
				change.catalog.add(PublicFixture)
			}) as never),
		).rejects.toThrow(/synchronous/i)
		await host.commit((change) => {
			escaped = change
			change.catalog.add(PublicFixture)
		})
		expect(() => escaped!.stop(PublicFixture)).toThrow(/cannot escape/i)
	})

	it('requires durable fork removal to be the only callback command', async () => {
		await using host = await createTestHost()
		const fork = ForkableFixture.fork('east')

		await host.start(fork)
		await expect(
			host.commit((change) => {
				change.forks.remove(fork)
				change.catalog.add(SupportingFixture)
			}),
		).rejects.toThrow(/must be the only command/i)
		expect(host.isRunning(fork)).toBe(true)
		await host.commit((change) => change.forks.remove(fork))
		expect(host.isRunning(fork)).toBe(false)
	})

	it('commits definition-wide replacement and stale-rejects the old constructor', async () => {
		const ReplacementV2 = lowerTestReplacement(
			ReplacementV1,
			class extends ReplacementV1 {
				override readonly version: number = 2
			},
			{ plugin: { displayName: 'Replacement v2' } },
		)
		await using host = await createTestHost()

		await host.start(ReplacementV1)
		await host.replaceDefinition(ReplacementV1, ReplacementV2)
		expect(host.require(ReplacementV2).version).toBe(2)
		expect(() => host.isRunning(ReplacementV1)).toThrow(/stale/i)
	})

	it('drains an expected lifecycle failure and accepts the next operation after its requested intent is cleared', async () => {
		await using host = await createTestHost()
		rollbackCleanup.mockClear()

		const failure = await host.commitExpectFail((change) => change.start(RollbackFixture))

		expect(failure.lifecycleReport.issues).toHaveLength(1)
		expect(failure.lifecycleReport.issues[0]).toMatchObject({
			kind: 'start_failed',
			message: 'expected public host rollback',
		})
		expect(rollbackCleanup).toHaveBeenCalledOnce()
		expect(host.isRunning(RollbackFixture)).toBe(false)

		await host.stop(RollbackFixture)
		await host.start(PublicFixture)
		expect(host.isRunning(PublicFixture)).toBe(true)
	})

	it('shares concurrent disposal settlement and rejects later operations', async () => {
		const host = await createTestHost()
		const first = host.close()
		const second = host.close()
		expect(second).toBe(first)
		await expect(host.start(PublicFixture)).rejects.toThrow(/closing or closed/i)
		await expect(host.http.fetch('/probe')).rejects.toThrow(/closing or closed/i)
		await first
	})
})
