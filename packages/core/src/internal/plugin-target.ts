import {
	isPluginRef,
	pluginDefaultNodeAddressOf,
	pluginDefinitionAddressOf,
	type PluginRef,
} from '../plugins/runtime/definition'
import {
	parsePluginDefinitionAddress,
	parsePluginNodeAddress,
	pluginDefinitionAddressEqual,
	type PluginDefaultNodeAddress,
	type PluginDefinitionAddress,
	type PluginForkNodeAddress,
	type PluginNodeAddress,
} from '../plugins/runtime/identity'
import type {
	IsErasedPluginConstructor,
	PluginSpecConfigInput,
	PluginSpecConfigOutput,
} from '../plugins/spec'
import type { PluginConstructor, PluginToken } from '../plugins/types'
import type { PluginControlDescriptorData } from './control-manifest'
import {
	DetachedPluginTargetError,
	isPluginFork,
	readPluginTargetEvidence,
	type AnyPluginControlForkTarget,
	type AnyPluginDescriptor,
	type PluginControlForkTarget,
	type PluginControlTypesOf,
	type PluginDescriptor,
	type PluginFork,
} from './plugin-target-store'

export {
	DetachedPluginTargetError,
	isPluginFork,
	type AnyPluginControlForkTarget,
	type AnyPluginDescriptor,
	type PluginControlForkTarget,
	type PluginDescriptor,
	type PluginFork,
}

export type PluginDefinitionTarget =
	| PluginToken
	| AnyPluginDescriptor
	| PluginRef
	| PluginFork
	| AnyPluginControlForkTarget
	| PluginDefinitionAddress
	| PluginNodeAddress

export type PluginNodeTarget =
	| PluginConstructor
	| PluginFork
	| AnyPluginDescriptor
	| AnyPluginControlForkTarget
	| PluginNodeAddress

export type PluginDefaultNodeTarget =
	| PluginConstructor
	| AnyPluginDescriptor
	| PluginDefaultNodeAddress

export type PluginForkNodeTarget = PluginFork | AnyPluginControlForkTarget | PluginForkNodeAddress

type TargetRawConfig = Readonly<Record<string, unknown>>
type SourceConstructorOfTarget<T> = T extends PluginConstructor
	? T
	: T extends PluginFork<infer P>
		? P
		: never

/** Derive raw config input type from any `PluginNodeTarget`; pure addresses and erased constructors fall back to open records. */
export type PluginTargetConfigInput<T extends PluginNodeTarget> = [
	SourceConstructorOfTarget<T>,
] extends [never]
	? T extends AnyPluginDescriptor | AnyPluginControlForkTarget
		? [PluginControlTypesOf<T>['input']] extends [never]
			? never
			: PluginControlTypesOf<T>['input']
		: TargetRawConfig
	: SourceConstructorOfTarget<T> extends infer P extends PluginConstructor
		? IsErasedPluginConstructor<P> extends true
			? TargetRawConfig
			: PluginSpecConfigInput<P>
		: TargetRawConfig

/** Derive validated config output type from any `PluginNodeTarget`; pure addresses and erased constructors fall back to open records. */
export type PluginTargetConfigOutput<T extends PluginNodeTarget> = [
	SourceConstructorOfTarget<T>,
] extends [never]
	? T extends AnyPluginDescriptor | AnyPluginControlForkTarget
		? [PluginControlTypesOf<T>['input']] extends [never]
			? TargetRawConfig
			: PluginControlTypesOf<T>['output']
		: TargetRawConfig
	: SourceConstructorOfTarget<T> extends infer P extends PluginConstructor
		? IsErasedPluginConstructor<P> extends true
			? TargetRawConfig
			: PluginSpecConfigOutput<P> extends object
				? PluginSpecConfigOutput<P>
				: TargetRawConfig
		: TargetRawConfig

export type ResolvedPluginNodeTarget =
	| Readonly<{
			kind: 'constructor'
			implementation: PluginConstructor
			address: PluginNodeAddress
	  }>
	| Readonly<{
			kind: 'control'
			descriptor: PluginControlDescriptorData
			address: PluginNodeAddress
	  }>
	| Readonly<{
			kind: 'address'
			address: PluginNodeAddress
	  }>

export type ResolvedSourceTestTarget = Readonly<{
	implementation: PluginConstructor
	address: PluginNodeAddress
}>

/** Normalize any definition target (Plugin class/token, Ref, Descriptor, Fork target, or Address) to its pure canonical definition address. */
export function resolvePluginDefinitionAddress(
	target: PluginDefinitionTarget,
): PluginDefinitionAddress {
	if (typeof target === 'function') {
		return pluginDefinitionAddressOf(target)
	}
	if (isPluginRef(target)) {
		return target.definitionAddress()
	}
	const evidence = readPluginTargetEvidence(target)
	if (evidence) {
		return evidence.address.definition
	}
	if (target && typeof target === 'object' && 'variant' in target && 'definition' in target) {
		return parsePluginNodeAddress(target).definition
	}
	return parsePluginDefinitionAddress(target)
}

/** Normalize any node target (concrete Plugin class, Fork target, Control descriptor, or pure Address) to its pure canonical node address. */
export function resolvePluginNodeAddress(target: PluginNodeTarget): PluginNodeAddress {
	return resolveNodeTarget(target).address
}

/** @internal Alias for entry-boundary normalization. */
export function resolveDefinitionTarget(target: PluginDefinitionTarget): PluginDefinitionAddress {
	return resolvePluginDefinitionAddress(target)
}

/** @internal Entry-boundary node target normalization preserving execution evidence when present. */
export function resolveNodeTarget(target: PluginNodeTarget): ResolvedPluginNodeTarget {
	if (typeof target === 'function') {
		const address = pluginDefaultNodeAddressOf(target)
		return Object.freeze({
			kind: 'constructor' as const,
			implementation: target,
			address,
		})
	}
	if (isPluginRef(target)) {
		throw new TypeError(
			'[pluxel/core] PluginRef is a zero-load definition reference and cannot be passed directly as a node target; call .nodeAddress() or .nodeAddress(forkId)',
		)
	}
	const evidence = readPluginTargetEvidence(target)
	if (evidence) {
		if (evidence.kind === 'constructor') {
			return Object.freeze({
				kind: 'constructor' as const,
				implementation: evidence.implementation,
				address: evidence.address,
			})
		}
		return Object.freeze({
			kind: 'control' as const,
			descriptor: evidence.descriptor,
			address: evidence.address,
		})
	}
	const address = parsePluginNodeAddress(target)
	return Object.freeze({ kind: 'address' as const, address })
}

/** @internal Strict normalization for `@pluxel/test` requiring an original concrete source class or its `.fork(id)` target. */
export function resolveSourceTestTarget(
	target: PluginConstructor | PluginFork,
): ResolvedSourceTestTarget {
	if (typeof target === 'function') {
		const address = pluginDefaultNodeAddressOf(target)
		return Object.freeze({ implementation: target, address })
	}
	if (isPluginRef(target)) {
		throw new TypeError(
			'[pluxel/test] Plugin target requires a concrete Plugin class or its .fork(id) target, not a PluginRef',
		)
	}
	const evidence = readPluginTargetEvidence(target)
	if (evidence?.kind === 'constructor') {
		if (
			!pluginDefinitionAddressEqual(
				evidence.address.definition,
				evidence.implementation.definitionAddress(),
			)
		) {
			throw new TypeError(
				'[pluxel/test] Plugin fork target and implementation evidence must identify the same definition',
			)
		}
		return Object.freeze({
			implementation: evidence.implementation,
			address: evidence.address,
		})
	}
	throw new TypeError(
		'[pluxel/test] Plugin target requires a concrete Plugin class or an original .fork(id) target',
	)
}
