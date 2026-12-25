import { assertStartTimeoutMs } from '../../context/plugin-execution'
import { BasePlugin } from '../composition/BasePlugin'
import type { PluginConfigSpec, PluginSpecGuard } from '../spec'
import type { Newable, PluginToken } from '../types'
import { registerPluginMarker } from './marker'

export interface PluginOptions<B extends PluginToken = PluginToken> {
	readonly provides?: B
	readonly displayName?: string
	readonly category?: string
	readonly startTimeoutMs?: number
}

const MAX_PLUGIN_CATEGORY_LENGTH = 64

function hasAsciiControlChar(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		if (value.charCodeAt(index) <= 0x1f) return true
	}
	return false
}

/** Shared by runtime validation, Host declarations, and static decorator lowering. */
export function isPluginCategory(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value.length > 0 &&
		value.length <= MAX_PLUGIN_CATEGORY_LENGTH &&
		value.trim() === value &&
		!hasAsciiControlChar(value)
	)
}

export function assertPluginCategory(value: unknown, label: string): asserts value is string {
	if (!isPluginCategory(value)) {
		throw new TypeError(
			`${label} must be a non-empty string of at most ${MAX_PLUGIN_CATEGORY_LENGTH} characters`,
		)
	}
}

function isBasePluginSubclass(value: unknown): value is PluginToken {
	return (
		typeof value === 'function' &&
		(value === BasePlugin || BasePlugin.prototype.isPrototypeOf((value as Function).prototype))
	)
}

function validateOptions<B extends PluginToken>(
	input: PluginOptions<B> | undefined,
): { readonly options: PluginOptions<B>; readonly provider?: PluginToken } {
	if (input === undefined) return { options: Object.freeze({}) }
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError('[pluxel/core] @Plugin options must be an object')
	}
	for (const key of Object.keys(input)) {
		if (
			key !== 'provides' &&
			key !== 'displayName' &&
			key !== 'category' &&
			key !== 'startTimeoutMs'
		) {
			throw new TypeError(`[pluxel/core] @Plugin options has unknown field ${key}`)
		}
	}
	let provider: PluginToken | undefined
	if (Object.hasOwn(input, 'provides')) {
		if (!isBasePluginSubclass(input.provides)) {
			throw new TypeError('[pluxel/core] @Plugin provides must be an abstract BasePlugin subclass')
		}
		provider = input.provides
	}
	const displayName = input.displayName
	if (
		displayName !== undefined &&
		(typeof displayName !== 'string' ||
			displayName.length === 0 ||
			displayName.trim() !== displayName)
	) {
		throw new TypeError('[pluxel/core] @Plugin displayName must be a non-empty string literal')
	}
	const category = input.category
	if (category !== undefined && !isPluginCategory(category)) {
		throw new TypeError(
			'[pluxel/core] @Plugin category must be a non-empty string literal of at most 64 characters',
		)
	}
	const startTimeoutMs = input.startTimeoutMs
	if (startTimeoutMs !== undefined) {
		assertStartTimeoutMs(startTimeoutMs, '[pluxel/core] @Plugin startTimeoutMs')
	}
	return {
		options: Object.freeze({
			...(displayName === undefined ? {} : { displayName }),
			...(category === undefined ? {} : { category }),
			...(startTimeoutMs === undefined ? {} : { startTimeoutMs }),
		}),
		provider,
	}
}

export function Plugin<B extends PluginToken = typeof BasePlugin>(
	options?: PluginOptions<B>,
): <
	C extends Newable<InstanceType<B>> & {
		readonly forkable?: true
		readonly $spec?: PluginConfigSpec
	},
>(
	ctor: C & PluginSpecGuard<NoInfer<C>>,
) => void {
	const { options: normalized, provider } = validateOptions(options)
	return (ctor) => {
		if (!isBasePluginSubclass(ctor)) {
			throw new TypeError('[pluxel/core] @Plugin target must extend BasePlugin')
		}
		if (provider && !provider.prototype.isPrototypeOf(ctor.prototype)) {
			throw new TypeError('[pluxel/core] @Plugin target must extend its abstract provider')
		}
		registerPluginMarker(
			ctor,
			Object.freeze({
				options: normalized,
				...(provider === undefined ? {} : { providerClass: provider }),
			}),
		)
	}
}
