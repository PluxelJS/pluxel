const entryBrand: unique symbol = Symbol('CommandContextEntry')

/** An opaque value issued by a trusted invocation entry point. */
export interface CommandContextEntry {
	readonly [entryBrand]: true
}

export interface CommandContextKey<T> {
	readonly name: string
	of(value: T): CommandContextEntry
}

type DependencyErrorFactory = (fields: {
	readonly message: string
	readonly cause?: unknown
}) => Error

export interface CommandContextOptions<T> {
	readonly validate?: (value: unknown) => void
	readonly signal?: (value: T) => AbortSignal | undefined
	readonly bind?: (value: T, run: { readonly signal: AbortSignal }) => T
	readonly mapError?: (error: unknown, dependencyError: DependencyErrorFactory) => Error | undefined
}

export interface CommandContextValue {
	readonly key: CommandContextKey<unknown>
	readonly value: unknown
	readonly options: CommandContextOptions<unknown>
}

const keys = new WeakSet<CommandContextKey<unknown>>()
const entries = new WeakMap<CommandContextEntry, CommandContextValue>()

export function createCommandContextKey<T>(
	name: string,
	options: CommandContextOptions<T> = {},
): CommandContextKey<T> {
	if (typeof name !== 'string' || !name || name.trim() !== name)
		throw new TypeError('Expected a nonempty command context name without surrounding whitespace')
	const hooks = Object.freeze({ ...options })
	for (const hook of [hooks.validate, hooks.signal, hooks.bind, hooks.mapError]) {
		if (hook !== undefined && typeof hook !== 'function')
			throw new TypeError(`Expected callback options for command context ${name}`)
	}
	const key: CommandContextKey<T> = Object.freeze({
		name,
		of(value: T): CommandContextEntry {
			hooks.validate?.(value)
			const entry: CommandContextEntry = Object.freeze({ [entryBrand]: true as const })
			entries.set(entry, { key, value, options: hooks as CommandContextOptions<unknown> })
			return entry
		},
	})
	keys.add(key)
	return key
}

export function isCommandContextKey(value: unknown): value is CommandContextKey<unknown> {
	return keys.has(value as CommandContextKey<unknown>)
}

export function readCommandContextEntry(entry: CommandContextEntry): CommandContextValue {
	const context = entries.get(entry)
	if (context === undefined)
		throw new TypeError('Expected an entry issued by a command context key')
	context.options.validate?.(context.value)
	return context
}
