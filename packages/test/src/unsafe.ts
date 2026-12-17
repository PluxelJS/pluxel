/**
 * Unsafe / low-level exports for specialized tests.
 *
 * DO NOT use these for normal plugin tests — prefer the smallest public host from
 * `@pluxel/test`.
 * These exist only for cases where you are explicitly testing lowered definition/config facts.
 */

import {
	PLUXEL_SPEC,
	Plugin,
	resolvePluginDefinitionAddress,
	type ForkablePluginConstructor,
	type PluginConstructor,
	type PluginDefinitionTarget,
	type PluginOptions,
	type PluginSourceForkTarget,
	type PluginToken,
} from '@pluxel/core'
import { __setPluginDefinition, PLUGIN_LOWERING_ABI_VERSION } from '@pluxel/core/toolchain'

export type LowerTestReplacementOptions<TForkable extends true | undefined = true | undefined> =
	Readonly<{
		/** Marker facts owned by this replacement evaluation. */
		plugin?: PluginOptions
		/** Mark this replacement evaluation as forkable and attach own `[PLUXEL_SPEC]`. */
		forkable?: TForkable
		/** Direct constructor requirements; aggregate graph edges are derived during ingestion. */
		requires?: readonly PluginDefinitionTarget[]
		/** Optional edges owned by this replacement evaluation. */
		optional?: readonly PluginDefinitionTarget[]
		/** Attachment edges owned by this replacement evaluation. */
		attachments?: readonly PluginDefinitionTarget[]
		/** Abstract capability published by this replacement evaluation. */
		provides?: PluginToken
	}>

/**
 * Model a fresh semantic evaluation of an existing canonical Plugin export.
 *
 * The replacement class must be undecorated and must not already have lowering facts. This helper
 * deliberately writes the target definition address onto the candidate itself. The public Runtime
 * test host never rewrites a foreign candidate or clones facts from the previous implementation.
 */
export function lowerTestReplacement<
	T extends PluginConstructor,
	const TForkable extends true | undefined = undefined,
>(
	previous: PluginConstructor | PluginSourceForkTarget,
	replacement: T,
	options: LowerTestReplacementOptions<TForkable> = {},
): TForkable extends true ? ForkablePluginConstructor<T> : T {
	if (
		options.provides !== undefined &&
		options.plugin?.provides !== undefined &&
		options.provides !== options.plugin.provides
	) {
		throw new TypeError(
			'[pluxel/test/unsafe] Conflicting provides in lowerTestReplacement options and options.plugin',
		)
	}
	const provides = options.provides ?? options.plugin?.provides
	const ownSpec = Object.hasOwn(replacement, PLUXEL_SPEC)
		? (replacement as unknown as Record<PropertyKey, unknown>)[PLUXEL_SPEC]
		: undefined
	const ownForkable =
		ownSpec !== undefined &&
		ownSpec !== null &&
		typeof ownSpec === 'object' &&
		(ownSpec as { forkable?: unknown }).forkable === true
	const forkable = options.forkable === true || ownForkable ? true : undefined
	if (options.forkable === true && !ownForkable) {
		const baseSpec =
			ownSpec !== undefined && ownSpec !== null && typeof ownSpec === 'object' ? ownSpec : {}
		Object.defineProperty(replacement, PLUXEL_SPEC, {
			value: Object.freeze({ ...baseSpec, forkable: true }),
			configurable: true,
		})
	}
	const pluginOptions: PluginOptions | undefined =
		provides !== undefined ? { ...options.plugin, provides } : options.plugin
	Plugin(pluginOptions)(replacement as never)
	__setPluginDefinition(replacement, {
		abiVersion: PLUGIN_LOWERING_ABI_VERSION,
		kind: 'plugin',
		definition: previous.definitionAddress(),
		...(options.requires === undefined
			? {}
			: {
					constructorRequires: options.requires.map((plugin) =>
						resolvePluginDefinitionAddress(plugin),
					),
				}),
		...(options.optional === undefined
			? {}
			: { optional: options.optional.map((plugin) => resolvePluginDefinitionAddress(plugin)) }),
		...(options.attachments === undefined
			? {}
			: {
					attachments: options.attachments.map((plugin) => resolvePluginDefinitionAddress(plugin)),
				}),
		...(provides === undefined ? {} : { provides: provides.definitionAddress() }),
		...(forkable === true ? { forkable: true as const } : {}),
	})
	return replacement as TForkable extends true ? ForkablePluginConstructor<T> : T
}

export {
	__definePluginRef,
	__setPluginConfig,
	__setPluginDefinition,
	__setPluginPartConfig,
	__setPluginPartOptional,
	__setPluginPartRequires,
	__setPluginParts,
	PLUGIN_LOWERING_ABI_VERSION,
	PluginLoweringError,
} from '@pluxel/core/toolchain'
export type {
	PluginConfigLoweringPayload,
	PluginDefinitionLoweringPayload,
	PluginLoweringErrorCode,
	PluginLoweringHeader,
	PluginPartConfigLoweringPayload,
	PluginPartOptionalLoweringPayload,
	PluginPartRequiresLoweringPayload,
	PluginPartsLoweringPayload,
	PluginRefLoweringPayload,
} from '@pluxel/core/toolchain'
export { consumePluginDefinitionCandidate } from '@pluxel/core/internal'
export type { ConcretePluginDefinitionCandidate } from '@pluxel/core/internal'
