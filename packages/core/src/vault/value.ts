import { VaultError } from './error'

export function cloneJson<T>(value: T): T {
	const seen = new Set<object>()
	const copy = (input: unknown): unknown => {
		if (input === null || typeof input === 'string' || typeof input === 'boolean') return input
		if (typeof input === 'number' && Number.isFinite(input)) return input
		if (!input || typeof input !== 'object' || seen.has(input))
			throw new VaultError('INVALID_FORMAT', 'Vault values must be finite acyclic JSON data.')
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
				'INVALID_FORMAT',
				'Vault values must contain only enumerable JSON fields and dense array indices.',
			)
		if (!Array.isArray(input) && prototype !== Object.prototype && prototype !== null)
			throw new VaultError('INVALID_FORMAT', 'Vault values must be plain JSON data.')
		seen.add(input)
		try {
			const output: Record<string, unknown> | unknown[] = Array.isArray(input)
				? []
				: Object.create(null)
			for (const key of keys) {
				const descriptor = Object.getOwnPropertyDescriptor(input, key)!
				if (!('value' in descriptor))
					throw new VaultError('INVALID_FORMAT', 'Vault values cannot contain accessors.')
				Object.defineProperty(output, key, {
					value: copy(descriptor.value),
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
	return copy(value) as T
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
