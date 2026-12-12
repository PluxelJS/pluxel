import type { AnyTaggedError } from 'better-result'
import { assertCoreConfigObject } from '../context/core-config-object'

declare const entryBrand: unique symbol
declare const valueType: unique symbol

/** An opaque value issued by the associated trusted invocation key. */
export interface CallContextEntry<Key = unknown> {
	readonly [entryBrand]: Key
}

export interface CallContextKey<T, Name extends string = string> {
	readonly name: Name
	readonly [valueType]: (value: T) => T
	of(value: T): CallContextEntry<CallContextKey<T, Name>>
}

interface CallContextOptions<T> {
	readonly validate?: (value: unknown) => void
	readonly signal?: (value: T) => AbortSignal | undefined
	readonly bind?: (value: T, run: { readonly signal: AbortSignal }) => T
	readonly mapError?: (error: unknown) => AnyTaggedError | undefined
}

export interface CallContextValue {
	readonly key: CallContextKey<any>
	readonly value: unknown
	readonly options: CallContextOptions<unknown>
}

const keys = new WeakSet<object>()
const entries = new WeakMap<CallContextEntry, CallContextValue>()

const callContextOptionFields = new Set(['validate', 'signal', 'bind', 'mapError'])

/** Define a reusable key for trusted values issued by the server. */
export function defineCallContext<T, const Name extends string = string>(
	name: Name,
	options: CallContextOptions<T> = {},
): CallContextKey<T, Name> {
	if (typeof name !== 'string' || !name || name.trim() !== name)
		throw new TypeError('Expected a nonempty call context name without surrounding whitespace')
	assertCoreConfigObject(options, `[core] call context ${name} options`, callContextOptionFields)
	const hooks = Object.freeze({ ...options })
	for (const hook of [hooks.validate, hooks.signal, hooks.bind, hooks.mapError]) {
		if (hook !== undefined && typeof hook !== 'function')
			throw new TypeError(`Expected callback options for call context ${name}`)
	}
	const key = Object.freeze({
		name,
		of(value: T): CallContextEntry<CallContextKey<T, Name>> {
			hooks.validate?.(value)
			const entry = Object.freeze({}) as CallContextEntry<CallContextKey<T, Name>>
			entries.set(entry, { key, value, options: hooks as CallContextOptions<unknown> })
			return entry
		},
	}) as CallContextKey<T, Name>
	keys.add(key)
	return key
}

export function isCallContextKey(value: unknown): value is CallContextKey<any> {
	return keys.has(value as object)
}

export function readCallContextEntry(entry: CallContextEntry): CallContextValue {
	const context = entries.get(entry)
	if (context === undefined) throw new TypeError('Expected an entry issued by a call context key')
	context.options.validate?.(context.value)
	return context
}
