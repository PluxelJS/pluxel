import { describe, expect, it } from 'vitest'
import * as v from 'valibot'
import {
	BasePlugin,
	definePluginRef,
	Plugin,
	PluginPart,
	type ConfigControl,
	type PluginDefinitionAddress,
	type PluginInit,
} from '@pluxel/core'
import {
	closeOwnerInvocations,
	consumePluginDefinitionCandidate,
	installPluginConfigAccess,
	type PluginConfigAccess,
	type PluginConfigOperation,
} from '@pluxel/core/internal'
import { createCoreInternalTestHost, createCoreTestHost } from '@pluxel/core/internal/test'
import {
	__setPluginConfig,
	__setPluginDefinition,
	PLUGIN_LOWERING_ABI_VERSION,
} from '@pluxel/core/toolchain'

let seq = 0
function defAddr(exportName: string): PluginDefinitionAddress {
	return {
		entry: {
			kind: 'source-entry',
			sourceSpace: 'app',
			path: `tests/plugin-author-surface-${++seq}.ts`,
		},
		exportName,
	}
}

const OwnerConfig = v.object({ enabled: v.optional(v.boolean(), true) })
const PartConfig = v.object({ retries: v.optional(v.number(), 3) })

let partAEscapedCall: (() => unknown) | undefined
let partBCaughtPartAEscape = false

class ChildPartA extends PluginPart<OwnerWithParts> {
	declare static readonly $spec: typeof PartConfig
	readonly config = this.$use.config(PartConfig)
	protected override init(setup: PluginInit) {
		partAEscapedCall = () => setup.configControl(PartConfig)
	}
}

class ChildPartB extends PluginPart<OwnerWithParts> {
	protected override init() {
		try {
			partAEscapedCall?.()
		} catch (error) {
			if (
				error instanceof Error &&
				error.message.includes('only available during the owner init()')
			) {
				partBCaughtPartAEscape = true
			}
		}
	}
}

@Plugin()
class OwnerWithParts extends BasePlugin {
	declare static readonly $spec: {
		readonly config: typeof OwnerConfig
		readonly parts: { readonly partA: typeof ChildPartA }
	}
	readonly config = this.$use.config(OwnerConfig)
	readonly partA = this.$use.part(ChildPartA)
	readonly partB = this.$use.part(ChildPartB)
	callEscapedControl!: () => unknown
	callEscapedOnUpdate!: () => unknown
	control1!: ConfigControl<typeof OwnerConfig>
	control2!: ConfigControl<typeof OwnerConfig>
	controlBySchema!: ConfigControl<typeof OwnerConfig>
	crossOwnerError: unknown

	protected override init(setup: PluginInit) {
		this.callEscapedControl = () => setup.configControl(this.config)
		this.callEscapedOnUpdate = () => setup.onConfigUpdate(this.config, () => {})
		this.control1 = setup.configControl(this.config)
		this.control2 = setup.configControl(this.config)
		this.controlBySchema = setup.configControl(OwnerConfig)
		try {
			setup.configControl(this.partA.config)
		} catch (error) {
			this.crossOwnerError = error
		}
	}
}

const disposableEvents: string[] = []
let disposableAttachmentSignal!: AbortSignal

@Plugin()
class TargetProvider extends BasePlugin {}

const TargetRef = definePluginRef<TargetProvider>()

class SyncDisposablePart extends PluginPart<DisposableOwner> {
	protected override init(): Disposable {
		return {
			[Symbol.dispose]() {
				disposableEvents.push('part:sync-dispose')
			},
		}
	}
}

@Plugin()
class DisposableOwner extends BasePlugin {
	readonly part = this.$use.part(SyncDisposablePart)
	protected override init(setup: PluginInit): AsyncDisposable {
		setup.attachTo(TargetRef, (_provider, ctx) => {
			disposableAttachmentSignal = ctx.signal
			return {
				async [Symbol.asyncDispose]() {
					await Promise.resolve()
					disposableEvents.push('attachment:async-dispose')
				},
			} satisfies AsyncDisposable
		})
		return {
			async [Symbol.asyncDispose]() {
				await Promise.resolve()
				disposableEvents.push('owner:async-dispose')
			},
		}
	}
}

describe('Plugin author surface ($use, PluginInit, ctx.signal, TC39 disposal)', () => {
	it('fails fast when this.$use.config() is called twice or after construction', async () => {
		class DoubleConfig extends BasePlugin {
			readonly a = (() => {
				const use = this.$use
				return use.config(OwnerConfig)
			})()
			readonly b = (() => {
				const use = this.$use
				return use.config(OwnerConfig)
			})()
		}
		Plugin()(DoubleConfig)
		__setPluginDefinition(DoubleConfig, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: defAddr('DoubleConfig'),
		})
		__setPluginConfig(DoubleConfig, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			fieldName: 'a',
			schema: OwnerConfig,
		})

		class LateUseConfig extends BasePlugin {
			readonly config = (() => {
				const use = this.$use
				return use.config(OwnerConfig)
			})()
			callLateConfig() {
				const use = this.$use
				return use.config(OwnerConfig)
			}
			callLatePart() {
				class UnusedPart extends PluginPart<LateUseConfig> {}
				const use = this.$use
				return use.part(UnusedPart)
			}
		}
		Plugin()(LateUseConfig)
		__setPluginDefinition(LateUseConfig, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: defAddr('LateUseConfig'),
		})
		__setPluginConfig(LateUseConfig, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			fieldName: 'config',
			schema: OwnerConfig,
		})

		class LateUseInInit extends BasePlugin {
			protected override init() {
				const use = this.$use
				use.config(OwnerConfig)
			}
		}
		Plugin()(LateUseInInit)
		__setPluginDefinition(LateUseInInit, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: defAddr('LateUseInInit'),
		})

		{
			await using host = createCoreTestHost()
			const doubleFailure = await host.commitExpectFail((change) => change.add(DoubleConfig))
			expect(doubleFailure.lifecycleReport.issues[0]?.message).toContain(
				'may only call this.$use.config() once',
			)
		}

		{
			await using host = createCoreTestHost()
			const initFailure = await host.commitExpectFail((change) => change.add(LateUseInInit))
			expect(initFailure.lifecycleReport.issues[0]?.message).toContain(
				'only available during construction',
			)
		}

		await using host = createCoreTestHost()
		const live = await host.add(LateUseConfig)
		expect(() => live.callLateConfig()).toThrow(/only available during construction/)
		expect(() => live.callLatePart()).toThrow(/only available during construction/)
	})

	it('makes init.configControl() idempotent within init(), enforces window & ownership, and returns generation_changed after stop', async () => {
		const recordedOps: Array<{ path: readonly string[]; op: PluginConfigOperation; rev?: string }> =
			[]
		partAEscapedCall = undefined
		partBCaughtPartAEscape = false

		await using host = createCoreInternalTestHost()
		installPluginConfigAccess(
			host.ctx,
			async (scope: PluginConfigAccess, op: PluginConfigOperation, rev?: string) => {
				recordedOps.push({ path: scope.path, op, rev })
				return {
					ok: true as const,
					config: { enabled: true },
					managedInput: { enabled: true },
					managedRevision: 'rev-1',
					mode: 'saved-first' as const,
					readonly: false,
					shadowedPaths: [],
					secrets: [],
					desiredRevision: 1,
					appliedRevision: 1,
					application: 'applied' as const,
					persistence: { status: 'unchanged' as const },
				}
			},
		)

		const owner = await host.start(OwnerWithParts)
		expect(partBCaughtPartAEscape).toBe(true)
		expect(owner.control1).toBe(owner.control2)
		expect(owner.control1).toBe(owner.controlBySchema)
		expect(Object.isFrozen(owner.control1)).toBe(true)
		expect(owner.crossOwnerError).toBeInstanceOf(Error)
		expect((owner.crossOwnerError as Error).message).toContain(
			'belongs to another Plugin/Part owner',
		)

		// Escaped init handle rejects every method once init() has returned.
		expect(() => owner.callEscapedControl()).toThrow(/only available during the owner init\(\)/)
		expect(() => owner.callEscapedOnUpdate()).toThrow(/only available during the owner init\(\)/)

		// Live ConfigControl dispatches to host access and validates expectedManagedRevision.
		expect(await owner.control1.get()).toMatchObject({ ok: true, managedRevision: 'rev-1' })
		expect(
			await owner.control1.patch({ set: { enabled: false } }, { expectedManagedRevision: '' }),
		).toMatchObject({
			ok: false,
			code: 'invalid_input',
		})
		expect(
			await owner.control1.patch({ set: { enabled: false } }, { expectedManagedRevision: 'rev-1' }),
		).toMatchObject({ ok: true })
		expect(recordedOps).toHaveLength(2)

		// After stopping the generation, ConfigControl returns generation_changed cleanly.
		host.remove(OwnerWithParts)
		await host.commit()
		expect(await owner.control1.get()).toMatchObject({ ok: false, code: 'generation_changed' })
		expect(
			await owner.control1.patch({ set: { enabled: true } }, { expectedManagedRevision: 'rev-1' }),
		).toMatchObject({ ok: false, code: 'generation_changed' })
		expect(await owner.control1.reset({ expectedManagedRevision: 'rev-1' })).toMatchObject({
			ok: false,
			code: 'generation_changed',
		})
	})

	it('hides $use and init from caller facades', async () => {
		class SecretSurface extends BasePlugin {
			value = 42
			protected override init() {}
		}
		Plugin()(SecretSurface)
		__setPluginDefinition(SecretSurface, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: defAddr('SecretSurface'),
		})

		class SurfaceConsumer extends BasePlugin {
			constructor(readonly dep: SecretSurface) {
				super()
			}
		}
		Plugin()(SurfaceConsumer)
		__setPluginDefinition(SurfaceConsumer, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: defAddr('SurfaceConsumer'),
			constructorRequires: [SecretSurface.definitionAddress()],
		})

		await using host = createCoreTestHost()
		const [, consumer] = await host.add([SecretSurface, SurfaceConsumer])
		expect(consumer.dep.value).toBe(42)
		expect(Reflect.get(consumer.dep, '$use')).toBeUndefined()
		expect(Reflect.get(consumer.dep, 'init')).toBeUndefined()
	})

	it('exposes ctx.signal and links init.signal to both timeout and ctx.signal withdrawal', async () => {
		const entered = Promise.withResolvers<{
			ctxSignal: AbortSignal
			initSignal: AbortSignal
			ctx: any
		}>()
		const release = Promise.withResolvers<void>()

		class SignalOwner extends BasePlugin {
			protected override async init(setup: PluginInit) {
				entered.resolve({ ctxSignal: this.ctx.signal, initSignal: setup.signal, ctx: this.ctx })
				await release.promise
			}
		}
		Plugin({ startTimeoutMs: 5_000 })(SignalOwner)
		__setPluginDefinition(SignalOwner, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: defAddr('SignalOwner'),
		})

		await using host = createCoreInternalTestHost()
		host.add(SignalOwner)
		const starting = host.commitAllowFail()
		try {
			const { ctxSignal, initSignal, ctx } = await entered.promise
			expect(ctxSignal.aborted).toBe(false)
			expect(initSignal.aborted).toBe(false)
			// Aborting ctx.signal via owner invocation closure also aborts init.signal immediately.
			const reason = new Error('generation withdrawn mid-init')
			void closeOwnerInvocations(ctx, reason)
			expect(ctxSignal.aborted).toBe(true)
			expect(initSignal.aborted).toBe(true)
		} finally {
			release.resolve()
			await starting
		}

		// Also verify live ctx.signal aborts on normal stop.
		class LiveSignal extends BasePlugin {}
		Plugin()(LiveSignal)
		__setPluginDefinition(LiveSignal, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: defAddr('LiveSignal'),
		})

		const live = await host.start(LiveSignal)
		const liveSignal = live.ctx.signal
		expect(liveSignal.aborted).toBe(false)
		host.remove(LiveSignal)
		await host.commit()
		expect(liveSignal.aborted).toBe(true)
	})

	it('invokes TC39 Disposable and AsyncDisposable cleanups returned from Plugin init(), Part init(), and attachTo()', async () => {
		disposableEvents.length = 0

		await using host = createCoreTestHost()
		await host.add([TargetProvider, DisposableOwner])
		expect(disposableAttachmentSignal.aborted).toBe(false)

		await host.remove(DisposableOwner)
		expect(disposableAttachmentSignal.aborted).toBe(true)
		expect(disposableEvents).toEqual([
			'attachment:async-dispose',
			'owner:async-dispose',
			'part:sync-dispose',
		])
	})

	it('validates @Plugin({ category }) and propagates it to the lowered definition declaration', () => {
		class CategorizedPlugin extends BasePlugin {}
		Plugin({ displayName: 'Categorized', category: 'Channels' })(CategorizedPlugin)
		__setPluginDefinition(CategorizedPlugin, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: defAddr('CategorizedPlugin'),
		})
		expect(consumePluginDefinitionCandidate(CategorizedPlugin).declaration.category).toBe(
			'Channels',
		)

		for (const invalid of ['', '   ', ' Channels', 'Channels ', 'a'.repeat(65), 'bad\ncat', 123]) {
			expect(() => Plugin({ category: invalid as never })).toThrow(
				'[pluxel/core] @Plugin category must be a non-empty string literal of at most 64 characters',
			)
		}
	})
})
