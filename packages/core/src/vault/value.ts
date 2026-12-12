import { VaultError } from './error'
import { MAX_RELEASE_PLAIN_BYTES } from './options'

const encoder = new TextEncoder()

export function cloneJson<T>(value: T, maxBytes: number = MAX_RELEASE_PLAIN_BYTES): T {
	const seen = new Set<object>()
	let remaining = maxBytes
	const consume = (bytes: number) => {
		remaining -= bytes
		if (remaining < 0)
			throw new VaultError('invalid_format', 'Vault JSON value exceeds its size limit.')
	}
	const consumeText = (input: string) => {
		if (input.length + 2 > remaining) consume(remaining + 1)
		consume(encoder.encode(JSON.stringify(input)).byteLength)
	}
	const copy = (input: unknown, depth: number): unknown => {
		if (depth > 64)
			throw new VaultError('invalid_format', 'Vault JSON value exceeds its depth limit.')
		if (typeof input === 'string') {
			consumeText(input)
			return input
		}
		if (
			input === null ||
			typeof input === 'boolean' ||
			(typeof input === 'number' && Number.isFinite(input))
		) {
			consume(String(input).length)
			return input
		}
		if (!input || typeof input !== 'object' || seen.has(input))
			throw new VaultError('invalid_format', 'Vault values must be finite acyclic JSON data.')
		const prototype = Object.getPrototypeOf(input)
		const names = Object.getOwnPropertyNames(input)
		const keys = Object.keys(input)
		if (
			Object.getOwnPropertySymbols(input).length > 0 ||
			(Array.isArray(input)
				? names.length !== input.length + 1 ||
					keys.length !== input.length ||
					keys.some((key, index) => key !== String(index))
				: names.length !== keys.length)
		)
			throw new VaultError(
				'invalid_format',
				'Vault values must contain only enumerable JSON fields and dense array indices.',
			)
		if (!Array.isArray(input) && prototype !== Object.prototype && prototype !== null)
			throw new VaultError('invalid_format', 'Vault values must be plain JSON data.')
		seen.add(input)
		try {
			const array = Array.isArray(input)
			const output: Record<string, unknown> | unknown[] = array ? [] : {}
			consume(2 + Math.max(0, keys.length - 1))
			for (const key of keys) {
				if (!array) {
					consumeText(key)
					consume(1)
				}
				const descriptor = Object.getOwnPropertyDescriptor(input, key)!
				if (!('value' in descriptor))
					throw new VaultError('invalid_format', 'Vault values cannot contain accessors.')
				Object.defineProperty(output, key, {
					value: copy(descriptor.value, depth + 1),
					enumerable: true,
					writable: true,
					configurable: true,
				})
			}
			return output
		} finally {
			seen.delete(input)
		}
	}
	return copy(value, 0) as T
}
export function freezeJson<T>(input: T): T {
	if (input && typeof input === 'object') {
		for (const child of Object.values(input)) freezeJson(child)
		Object.freeze(input)
	}
	return input
}

/** Compare validated immutable JSON values after an external replacement reuses a revision. */
export function sameJson(left: unknown, right: unknown): boolean {
	if (left === right) return true
	if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
	if (Array.isArray(left) !== Array.isArray(right)) return false
	const a = left as Record<string, unknown>
	const b = right as Record<string, unknown>
	const keys = Object.keys(a)
	return (
		keys.length === Object.keys(b).length &&
		keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
	)
}
