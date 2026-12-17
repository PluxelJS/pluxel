import { assertStartTimeoutMs } from '../../context/plugin-execution'
import { BasePlugin } from '../composition/BasePlugin'
import type { PLUXEL_SPEC } from '../composition/symbols'
import type { PluginSpecDeclaration, PluginSpecGuard } from '../spec'
import type { Newable, PluginToken } from '../types'
import { registerPluginMarker } from './marker'

export interface PluginOptions<B extends PluginToken = PluginToken> {
	readonly provides?: B
	readonly displayName?: string
	readonly startTimeoutMs?: number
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
		if (key !== 'provides' && key !== 'displayName' && key !== 'startTimeoutMs') {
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
	const startTimeoutMs = input.startTimeoutMs
	if (startTimeoutMs !== undefined) {
		assertStartTimeoutMs(startTimeoutMs, '[pluxel/core] @Plugin startTimeoutMs')
	}
	return {
		options: Object.freeze({
			...(displayName === undefined ? {} : { displayName }),
			...(startTimeoutMs === undefined ? {} : { startTimeoutMs }),
		}),
		provider,
	}
}

export function Plugin<B extends PluginToken = typeof BasePlugin>(
	options?: PluginOptions<B>,
): <
	C extends Newable<InstanceType<B>> & {
		readonly [PLUXEL_SPEC]?: PluginSpecDeclaration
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
