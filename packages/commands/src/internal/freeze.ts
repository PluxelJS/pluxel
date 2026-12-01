const deepFrozenValues = new WeakSet<object>()

export function deepFreeze<T>(value: T): T {
	if (!value || (typeof value !== 'object' && typeof value !== 'function')) return value
	if (deepFrozenValues.has(value)) return value
	for (const key of Reflect.ownKeys(value)) {
		const current = (value as Record<PropertyKey, unknown>)[key]
		if (current && (typeof current === 'object' || typeof current === 'function')) {
			deepFreeze(current)
		}
	}
	if (!Object.isFrozen(value)) Object.freeze(value)
	deepFrozenValues.add(value)
	return value
}
