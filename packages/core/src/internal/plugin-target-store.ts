import {
	canonicalDefaultNodeAddress,
	canonicalForkNodeAddress,
	type PluginDefaultNodeAddress,
	type PluginDefinitionAddress,
	type PluginForkNodeAddress,
	type PluginNodeAddress,
} from '../plugins/runtime/identity'
import type { PluginConstructor } from '../plugins/types'
import type { PluginControlDescriptorData } from './control-manifest'

type RawConfig = Readonly<Record<string, unknown>>

declare const PLUGIN_FORK_TARGET: unique symbol
declare const PLUGIN_DESCRIPTOR: unique symbol

export type PluginControlTypes<I, O extends object, S extends object> = Readonly<{
	input: I
	output: O
	instance: S
}>

/** Immutable fork target carrying source constructor evidence; covaries on `P` for typed config & instance inference. */
export interface PluginFork<out P extends PluginConstructor = PluginConstructor> {
	readonly [PLUGIN_FORK_TARGET]: Readonly<{
		readonly kind: 'constructor'
		readonly constructor: () => P
	}>
	definitionAddress(): PluginDefinitionAddress
	nodeAddress(): PluginForkNodeAddress
}

/** Immutable fork target carrying generated control evidence. */
export interface PluginControlForkTarget<
	I = RawConfig,
	O extends object = RawConfig,
	S extends object = object,
> {
	readonly [PLUGIN_FORK_TARGET]: Readonly<{
		readonly kind: 'control'
		readonly signature: PluginControlTypes<I, O, S>
		readonly invariant: (value: PluginControlTypes<I, O, S>) => PluginControlTypes<I, O, S>
	}>
	definitionAddress(): PluginDefinitionAddress
	nodeAddress(): PluginForkNodeAddress
}

/** Generated control descriptor. Never loads, constructs, or starts a Plugin. */
export type PluginDescriptor<
	I = RawConfig,
	O extends object = RawConfig,
	S extends object = object,
	Forkable extends boolean = boolean,
> = Readonly<{
	readonly [PLUGIN_DESCRIPTOR]: Readonly<{
		readonly signature: PluginControlTypes<I, O, S>
		readonly invariant: (value: PluginControlTypes<I, O, S>) => PluginControlTypes<I, O, S>
		readonly forkable: Forkable
	}>
	definitionAddress(): PluginDefinitionAddress
	nodeAddress(): PluginDefaultNodeAddress
}> &
	([Forkable] extends [never]
		? unknown
		: boolean extends Forkable
			? unknown
			: [Forkable] extends [true]
				? Readonly<{ fork(forkId: string): PluginControlForkTarget<I, O, S> }>
				: unknown)

/** Erased structural supertype of any `PluginDescriptor` (including unconfigured `I = never` and non-forkable descriptors). */
export interface AnyPluginDescriptor {
	readonly [PLUGIN_DESCRIPTOR]: Readonly<{
		readonly signature: PluginControlTypes<unknown, object, object>
		readonly forkable: boolean
	}>
	definitionAddress(): PluginDefinitionAddress
	nodeAddress(): PluginDefaultNodeAddress
}

/** Erased structural supertype of any `PluginControlForkTarget` (including unconfigured `I = never` fork targets). */
export interface AnyPluginControlForkTarget {
	readonly [PLUGIN_FORK_TARGET]: Readonly<{
		readonly kind: 'control'
		readonly signature: PluginControlTypes<unknown, object, object>
	}>
	definitionAddress(): PluginDefinitionAddress
	nodeAddress(): PluginForkNodeAddress
}

/** Extract the `PluginControlTypes<I, O, S>` payload from a `PluginDescriptor` or `PluginControlForkTarget`. */
export type PluginControlTypesOf<T> = T extends {
	readonly [PLUGIN_DESCRIPTOR]: Readonly<{
		readonly signature: infer Sig extends PluginControlTypes<any, any, any>
	}>
}
	? Sig
	: T extends {
				readonly [PLUGIN_FORK_TARGET]: Readonly<{
					readonly kind: 'control'
					readonly signature: infer Sig extends PluginControlTypes<any, any, any>
				}>
		  }
		? Sig
		: never

export type PluginTargetEvidence =
	| Readonly<{
			kind: 'constructor'
			implementation: PluginConstructor
			address: PluginForkNodeAddress
	  }>
	| Readonly<{
			kind: 'control'
			descriptor: PluginControlDescriptorData
			address: PluginNodeAddress
	  }>

// Cross-realm / shallow-copy tamper detection marker. Kept enumerable so `{ ...target }`
// preserves the marker while losing private WeakMap registration and fails closed.
const PLUGIN_TARGET_MARKER = Symbol.for('@pluxel/core/plugin-target')
const evidenceByTarget = new WeakMap<object, PluginTargetEvidence>()

/** A marked Plugin target was copied (`{ ...target }`) or originated from another Core realm. */
export class DetachedPluginTargetError extends TypeError {
	override readonly name = 'DetachedPluginTargetError'
	readonly code = 'detached_plugin_target' as const

	constructor() {
		super('[pluxel/core] Plugin target evidence was copied or detached')
		Object.setPrototypeOf(this, DetachedPluginTargetError.prototype)
	}
}

function requireEvidence(target: unknown): PluginTargetEvidence {
	if (!target || typeof target !== 'object') {
		throw new TypeError('[pluxel/core] Invalid Plugin target')
	}
	const evidence = evidenceByTarget.get(target)
	if (evidence) return evidence
	if (Object.getOwnPropertyDescriptor(target, PLUGIN_TARGET_MARKER)) {
		throw new DetachedPluginTargetError()
	}
	throw new TypeError('[pluxel/core] Invalid Plugin target')
}

const sourceForkTargetProto = Object.freeze({
	definitionAddress(this: object): PluginDefinitionAddress {
		return requireEvidence(this).address.definition
	},
	nodeAddress(this: object): PluginForkNodeAddress {
		return requireEvidence(this).address as PluginForkNodeAddress
	},
})

const controlForkTargetProto = Object.freeze({
	definitionAddress(this: object): PluginDefinitionAddress {
		return requireEvidence(this).address.definition
	},
	nodeAddress(this: object): PluginForkNodeAddress {
		return requireEvidence(this).address as PluginForkNodeAddress
	},
})

const controlDescriptorProto = Object.freeze({
	definitionAddress(this: object): PluginDefinitionAddress {
		return requireEvidence(this).address.definition
	},
	nodeAddress(this: object): PluginDefaultNodeAddress {
		return requireEvidence(this).address as PluginDefaultNodeAddress
	},
})

const forkableControlDescriptorProto = Object.freeze({
	definitionAddress(this: object): PluginDefinitionAddress {
		return requireEvidence(this).address.definition
	},
	nodeAddress(this: object): PluginDefaultNodeAddress {
		return requireEvidence(this).address as PluginDefaultNodeAddress
	},
	fork(this: object, forkId: string): PluginControlForkTarget {
		const evidence = requireEvidence(this)
		if (evidence.kind !== 'control' || !evidence.descriptor.forkable) {
			throw new TypeError('[pluxel/core] Plugin control descriptor does not allow fork nodes')
		}
		return createPluginControlForkTarget(evidence.descriptor, forkId)
	},
})

function mintTarget(proto: object, evidence: PluginTargetEvidence): object {
	const target = Object.create(proto) as Record<PropertyKey, unknown>
	target[PLUGIN_TARGET_MARKER] = Object.freeze({})
	Object.freeze(target)
	evidenceByTarget.set(target, evidence)
	return target
}

/** @internal Create a frozen source fork target backed by shared prototype and private WeakMap evidence. */
export function createPluginFork<P extends PluginConstructor>(
	implementation: P,
	definition: PluginDefinitionAddress,
	forkId: string,
): PluginFork<P> {
	const address = canonicalForkNodeAddress(definition, forkId)
	return mintTarget(
		sourceForkTargetProto,
		Object.freeze({ kind: 'constructor' as const, implementation, address }),
	) as PluginFork<P>
}

function createPluginControlForkTarget(
	descriptor: PluginControlDescriptorData,
	forkId: string,
): PluginControlForkTarget {
	const address = canonicalForkNodeAddress(descriptor.definition, forkId)
	return mintTarget(
		controlForkTargetProto,
		Object.freeze({ kind: 'control' as const, descriptor, address }),
	) as PluginControlForkTarget
}

/** @internal Create a frozen control descriptor backed by shared prototype and private WeakMap evidence. */
export function createPluginControlDescriptor(
	descriptor: PluginControlDescriptorData,
): PluginDescriptor {
	const address = canonicalDefaultNodeAddress(descriptor.definition)
	return mintTarget(
		descriptor.forkable ? forkableControlDescriptorProto : controlDescriptorProto,
		Object.freeze({ kind: 'control' as const, descriptor, address }),
	) as PluginDescriptor
}

/** @internal Read target evidence; copied or cross-realm targets fail closed with DetachedPluginTargetError. */
export function readPluginTargetEvidence(value: unknown): PluginTargetEvidence | undefined {
	if (!value || typeof value !== 'object') return undefined
	const evidence = evidenceByTarget.get(value)
	if (evidence) return evidence
	if (Object.getOwnPropertyDescriptor(value, PLUGIN_TARGET_MARKER)) {
		throw new DetachedPluginTargetError()
	}
	return undefined
}

/** @internal Whether a value is a live source `PluginFork` handle carrying constructor evidence. */
export function isPluginFork(value: unknown): value is PluginFork {
	return readPluginTargetEvidence(value)?.kind === 'constructor'
}
