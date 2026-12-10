const invalidJsonMessages = {
	nesting_limit_exceeded: 'nesting limit exceeded',
	sparse_array: 'sparse array',
	invalid_array_item: 'accessor or non-enumerable item',
	symbol_property: 'symbol-keyed property',
	invalid_property: 'accessor or non-enumerable property',
	symbol_array_property: 'symbol-keyed array property',
	non_index_array_property: 'non-index array property',
	non_finite_number: 'non-finite number',
	bigint: 'bigint',
	function: 'function',
	symbol: 'symbol',
	undefined: 'undefined',
	non_plain_object: 'non-plain object',
	cyclic_reference: 'cyclic reference',
} as const

export class JsonValueError extends TypeError {
	override readonly name = 'JsonValueError'
	readonly code = 'non_json_value'

	constructor(
		readonly reason: keyof typeof invalidJsonMessages,
		readonly path: Array<string | number>,
	) {
		super(`Value at ${formatPath(path)} is not valid JSON: ${invalidJsonMessages[reason]}`)
	}
}

const strictJsonSnapshots = new WeakSet<object>()
const maxJsonDepth = 256

/** Marks a snapshot only after its complete value has crossed the strict JSON boundary. */
export function markStrictJsonSnapshot<T>(value: T): T {
	if (value && typeof value === 'object') strictJsonSnapshots.add(value)
	return value
}

export function isStrictJsonSnapshot(value: unknown): boolean {
	return !!value && typeof value === 'object' && strictJsonSnapshots.has(value)
}

/** Structural equality for detached JSON facts, independent of property order. */
export function sameJsonFact(a: unknown, b: unknown): boolean {
	if (a === b) return true
	if (
		!a ||
		!b ||
		typeof a !== 'object' ||
		typeof b !== 'object' ||
		Array.isArray(a) !== Array.isArray(b)
	)
		return false
	return (
		Object.keys(a).length === Object.keys(b).length &&
		Object.entries(a).every(
			([key, value]) =>
				Object.hasOwn(b, key) && sameJsonFact(value, (b as Record<string, unknown>)[key]),
		)
	)
}

/** Canonical encoding of a detached JSON value for content identity. */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
	if (!value || typeof value !== 'object') return JSON.stringify(value)
	const record = value as Record<string, unknown>
	return (
		'{' +
		Object.keys(record)
			.sort()
			.map((key) => JSON.stringify(key) + ':' + canonicalJson(record[key]))
			.join(',') +
		'}'
	)
}

/** Clones a JSON value without the coercions and data loss of JSON.stringify(). */
export function cloneJsonValue(
	value: unknown,
	options?: JsonChecks & { ignoreSymbols?: boolean },
): unknown {
	return walk(value, [], new WeakSet<object>(), true, options?.ignoreSymbols === true, options)
}

type JsonChecks = {
	maxDepth?: number
	onKey?: (key: string, parent: readonly (string | number)[]) => void
}

/** Verifies values inserted by schema defaults without allocating a second clone. */
export function assertJsonValue(value: unknown, checks?: JsonChecks): void {
	walk(value, [], new WeakSet<object>(), false, false, checks)
}

function walk(
	value: unknown,
	path: Array<string | number>,
	ancestors: WeakSet<object>,
	copy: boolean,
	ignoreSymbols: boolean,
	checks?: JsonChecks,
): unknown {
	if (path.length > (checks?.maxDepth ?? maxJsonDepth))
		throw new JsonValueError('nesting_limit_exceeded', path)
	assertPrimitive(value, path)
	if (value === null || typeof value !== 'object') return value
	enter(value, path, ancestors)
	try {
		if (Array.isArray(value)) {
			const output: unknown[] = copy ? [] : value
			for (let index = 0; index < value.length; index += 1) {
				const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
				if (!descriptor) throw new JsonValueError('sparse_array', [...path, index])
				if (!descriptor.enumerable || !('value' in descriptor)) {
					throw new JsonValueError('invalid_array_item', [...path, index])
				}
				const current = walk(
					descriptor.value,
					[...path, index],
					ancestors,
					copy,
					ignoreSymbols,
					checks,
				)
				if (copy) output.push(current)
			}
			assertArrayKeys(value, path, ignoreSymbols)
			return output
		}
		assertPlainObject(value, path)
		const output: Record<string, unknown> = copy ? {} : (value as Record<string, unknown>)
		for (const key of Reflect.ownKeys(value)) {
			if (typeof key !== 'string') {
				if (ignoreSymbols) continue
				throw new JsonValueError('symbol_property', path)
			}
			const descriptor = Object.getOwnPropertyDescriptor(value, key)!
			if (!descriptor.enumerable || !('value' in descriptor)) {
				throw new JsonValueError('invalid_property', [...path, key])
			}
			checks?.onKey?.(key, path)
			const current = walk(descriptor.value, [...path, key], ancestors, copy, ignoreSymbols, checks)
			if (copy) {
				Object.defineProperty(output, key, {
					value: current,
					enumerable: true,
					configurable: true,
					writable: true,
				})
			}
		}
		return output
	} finally {
		ancestors.delete(value)
	}
}

function assertArrayKeys(
	value: unknown[],
	path: Array<string | number>,
	ignoreSymbols: boolean,
): void {
	for (const key of Reflect.ownKeys(value)) {
		if (key === 'length') continue
		if (typeof key === 'symbol') {
			if (ignoreSymbols) continue
			throw new JsonValueError('symbol_array_property', path)
		}
		const index = Number(key)
		if (!Number.isInteger(index) || index < 0 || index >= value.length || String(index) !== key) {
			throw new JsonValueError('non_index_array_property', [...path, key])
		}
	}
}

function assertPrimitive(value: unknown, path: Array<string | number>): void {
	const type = typeof value
	if (type === 'number' && !Number.isFinite(value)) {
		throw new JsonValueError('non_finite_number', path)
	}
	if (type === 'bigint' || type === 'function' || type === 'symbol' || type === 'undefined') {
		throw new JsonValueError(type, path)
	}
}

function assertPlainObject(value: object, path: Array<string | number>): void {
	const prototype = Object.getPrototypeOf(value)
	if (prototype !== Object.prototype && prototype !== null) {
		throw new JsonValueError('non_plain_object', path)
	}
}

function enter(value: object, path: Array<string | number>, ancestors: WeakSet<object>): void {
	if (ancestors.has(value)) throw new JsonValueError('cyclic_reference', path)
	ancestors.add(value)
}

function formatPath(path: Array<string | number>): string {
	if (path.length === 0) return '$'
	return `$${path.map((part) => (typeof part === 'number' ? `[${part}]` : `.${part}`)).join('')}`
}
