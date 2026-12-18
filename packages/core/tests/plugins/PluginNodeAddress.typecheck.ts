import { expectTypeOf } from 'vitest'
import * as v from 'valibot'
import {
	BasePlugin,
	definePluginRef,
	isForkablePlugin,
	resolvePluginDefinitionAddress,
	resolvePluginNodeAddress,
	type ForkablePluginConstructor,
	type PluginConstructor,
	type PluginDefaultNodeAddress,
	type PluginDefaultNodeTarget,
	type PluginDefinitionAddress,
	type PluginDefinitionTarget,
	type PluginFork,
	type PluginForkNodeAddress,
	type PluginForkNodeTarget,
	type PluginNodeAddress,
	type PluginNodeTarget,
	type PluginRef,
	type PluginToken,
} from '@pluxel/core'
import type {
	PluginControlForkTarget,
	PluginDescriptor,
} from '@pluxel/core/internal/control-reference'
import type { PluginSpecConfigInput } from '@pluxel/core/internal'
import type { PluginConstructorOf } from '@pluxel/core/internal/test'

declare const concrete: PluginConstructor
declare const token: PluginToken

export const concreteDefault: PluginDefaultNodeAddress = concrete.nodeAddress()
export const tokenDefinition: PluginDefinitionAddress = token.definitionAddress()

// @ts-expect-error BasePlugin.address() was renamed to definitionAddress().
export const legacyAddress = token.address()
// @ts-expect-error nodeAddress() no longer accepts a forkId parameter.
export const legacyForkArg = concrete.nodeAddress('east')
// @ts-expect-error Plain PluginConstructor is not guaranteed forkable.
export const nonForkableGeneric = concrete.fork('east')

abstract class StorageToken extends BasePlugin {
	abstract read(key: string): string
}

const CounterConfig = v.object({ initial: v.number() })

class CounterPlugin extends BasePlugin {
	declare static readonly $spec: typeof CounterConfig
	readonly count = 1
	increment(by: number): number {
		return this.count + by
	}
}

const RegionConfig = v.object({ region: v.string(), replicas: v.optional(v.number(), 1) })

class ForkablePlugin extends StorageToken {
	static readonly forkable = true
	declare static readonly $spec: typeof RegionConfig
	read(key: string): string {
		return key
	}
}

class ForkableSubPlugin extends ForkablePlugin {
	readonly extra = true
}

// Abstract capability token: definitionAddress() allowed, nodeAddress() & fork() rejected.
export const storageDef: PluginDefinitionAddress = StorageToken.definitionAddress()
// @ts-expect-error Abstract tokens cannot project a default node address.
export const abstractDefault = StorageToken.nodeAddress()
// @ts-expect-error Abstract tokens cannot create fork targets.
export const abstractFork = StorageToken.fork('east')

// Concrete non-forkable plugin: definitionAddress() & 0-arg nodeAddress() allowed, fork() rejected.
export const counterDef: PluginDefinitionAddress = CounterPlugin.definitionAddress()
export const counterDefault: PluginDefaultNodeAddress = CounterPlugin.nodeAddress()
// @ts-expect-error Non-forkable plugin rejects .fork().
export const counterFork = CounterPlugin.fork('east')
// @ts-expect-error Non-forkable plugin rejects forkId on .nodeAddress().
export const counterForkAddr = CounterPlugin.nodeAddress('east')
// @ts-expect-error Default node address is not a fork node address.
export const invalidFork: PluginForkNodeAddress = CounterPlugin.nodeAddress()

// Concrete forkable plugin: .fork() preserves exact constructor type & config inference.
expectTypeOf<typeof ForkablePlugin>().toExtend<ForkablePluginConstructor>()
const east = ForkablePlugin.fork('east')
expectTypeOf(east).toEqualTypeOf<PluginFork<typeof ForkablePlugin>>()
expectTypeOf<PluginConstructorOf<typeof east>>().toEqualTypeOf<typeof ForkablePlugin>()
expectTypeOf<PluginSpecConfigInput<PluginConstructorOf<typeof east>>>().toEqualTypeOf<{
	region: string
	replicas?: number | undefined
}>()
export const eastDef: PluginDefinitionAddress = east.definitionAddress()
export const eastNode: PluginForkNodeAddress = east.nodeAddress()
// @ts-expect-error Fork target nodeAddress() returns PluginForkNodeAddress, never default.
export const invalidDefault: PluginDefaultNodeAddress = east.nodeAddress()

// isForkablePlugin(ctor) compile-time narrowing on erased PluginConstructor and concrete unions.
export function forkIfSupported(
	ctor: PluginConstructor,
	maybeConcrete: typeof CounterPlugin | typeof ForkablePlugin,
): void {
	if (isForkablePlugin(ctor)) {
		expectTypeOf(ctor).toEqualTypeOf<ForkablePluginConstructor<PluginConstructor>>()
		const narrowedFork = ctor.fork('east')
		expectTypeOf(narrowedFork).toEqualTypeOf<
			PluginFork<ForkablePluginConstructor<PluginConstructor>>
		>()
	}
	if (isForkablePlugin(maybeConcrete)) {
		const narrowedConcreteFork = maybeConcrete.fork('east')
		expectTypeOf(narrowedConcreteFork).toExtend<PluginFork>()
		expectTypeOf(narrowedConcreteFork.nodeAddress()).toEqualTypeOf<PluginForkNodeAddress>()
	}
}

// Covariance safety on PluginFork<out P> and PluginRef<out T>.
const subEast = ForkableSubPlugin.fork('sub')
export const widenedSourceFork: PluginFork = subEast
declare const genericFork: PluginFork
// @ts-expect-error A widened PluginFork cannot narrow back to a specific subclass.
export const narrowedSourceFork: PluginFork<typeof ForkablePlugin> = genericFork

declare const authRef: PluginRef<CounterPlugin>
declare const baseRef: PluginRef<BasePlugin>
export const widenedRef: PluginRef = authRef
// @ts-expect-error PluginRef<BasePlugin> cannot masquerade as PluginRef<CounterPlugin>.
export const narrowedRef: PluginRef<CounterPlugin> = baseRef

abstract class PlainService {
	abstract ping(): void
}
// @ts-expect-error definePluginRef<T>() requires T extends BasePlugin.
export const invalidServiceRef = () => definePluginRef<PlainService>()

// PluginRef projections and target boundaries.
export const refDef: PluginDefinitionAddress = authRef.definitionAddress()
export const refDefaultNode: PluginDefaultNodeAddress = authRef.nodeAddress()
export const refForkNode: PluginForkNodeAddress = authRef.nodeAddress('east')
// @ts-expect-error PluginRef.forkNodeAddress() was removed in favor of nodeAddress(forkId).
export const legacyRefFork = authRef.forkNodeAddress('east')
// @ts-expect-error PluginRef.nodeAddress() requires a string forkId when provided.
export const invalidRefNumberFork = authRef.nodeAddress(123)
// @ts-expect-error Zero-arg PluginRef.nodeAddress() returns PluginDefaultNodeAddress, not fork.
export const refDefaultNotFork: PluginForkNodeAddress = authRef.nodeAddress()
// @ts-expect-error Fork-arg PluginRef.nodeAddress(forkId) returns PluginForkNodeAddress, not default.
export const refForkNotDefault: PluginDefaultNodeAddress = authRef.nodeAddress('east')
// @ts-expect-error PluginRef.definition was removed in favor of .definitionAddress().
export const legacyRefDef = authRef.definition
// @ts-expect-error PluginRef is a definition target, never directly a PluginNodeTarget.
export const refNotNodeTarget: PluginNodeTarget = authRef
export const refIsDefTarget: PluginDefinitionTarget = authRef
export const refNodeIsNodeTarget: PluginNodeTarget = authRef.nodeAddress()
export const refForkIsForkTarget: PluginForkNodeTarget = authRef.nodeAddress('east')

// PluginDescriptor<I, O, S, Forkable> forkability guard.
declare const singleDesc: PluginDescriptor<never, object, CounterPlugin, false>
declare const forkableDesc: PluginDescriptor<
	{ region: string },
	{ region: string },
	ForkablePlugin,
	true
>
export const singleDescDef: PluginDefinitionAddress = singleDesc.definitionAddress()
export const singleDescNode: PluginDefaultNodeAddress = singleDesc.nodeAddress()
// @ts-expect-error Non-forkable PluginDescriptor has no .fork() method.
export const singleDescFork = singleDesc.fork('east')
const controlFork = forkableDesc.fork('east')
expectTypeOf(controlFork).toEqualTypeOf<
	PluginControlForkTarget<{ region: string }, { region: string }, ForkablePlugin>
>()
export const controlForkDef: PluginDefinitionAddress = controlFork.definitionAddress()
export const controlForkNode: PluginForkNodeAddress = controlFork.nodeAddress()

// Default vs Fork target unions & normalizers.
export const validDefaultTargets: readonly PluginDefaultNodeTarget[] = [
	CounterPlugin,
	ForkablePlugin,
	singleDesc,
	forkableDesc,
	counterDefault,
	refDefaultNode,
]
// @ts-expect-error Fork target is not a PluginDefaultNodeTarget.
export const badDefaultTarget1: PluginDefaultNodeTarget = east
// @ts-expect-error Control fork target is not a PluginDefaultNodeTarget.
export const badDefaultTarget2: PluginDefaultNodeTarget = controlFork
// @ts-expect-error Fork node address is not a PluginDefaultNodeTarget.
export const badDefaultTarget3: PluginDefaultNodeTarget = eastNode

export const validForkTargets: readonly PluginForkNodeTarget[] = [
	east,
	controlFork,
	eastNode,
	refForkNode,
]
// @ts-expect-error Concrete Plugin constructor is not a PluginForkNodeTarget.
export const badForkTarget1: PluginForkNodeTarget = ForkablePlugin
// @ts-expect-error Default node address is not a PluginForkNodeTarget.
export const badForkTarget2: PluginForkNodeTarget = counterDefault
// @ts-expect-error Control descriptor is not a PluginForkNodeTarget.
export const badForkTarget3: PluginForkNodeTarget = forkableDesc

export const resolvedDef: PluginDefinitionAddress = resolvePluginDefinitionAddress(StorageToken)
export const resolvedDefFromRef: PluginDefinitionAddress = resolvePluginDefinitionAddress(authRef)
export const resolvedNode: PluginNodeAddress = resolvePluginNodeAddress(east)
export const resolvedNodeFromControl: PluginNodeAddress = resolvePluginNodeAddress(controlFork)
// @ts-expect-error Abstract token cannot be passed to resolvePluginNodeAddress().
export const badResolvedNode = resolvePluginNodeAddress(StorageToken)
// @ts-expect-error PluginRef cannot be passed to resolvePluginNodeAddress().
export const badResolvedRef = resolvePluginNodeAddress(authRef)
