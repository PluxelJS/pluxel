const deepFrozenValues = new WeakSet<object>()

export function deepFreeze<T>(value: T, visiting: WeakSet<object> = new WeakSet<object>()): T {
	if (!value || (typeof value !== 'object' && typeof value !== 'function')) return value
	if (deepFrozenValues.has(value)) return value
	if (visiting.has(value)) return value
	visiting.add(value)
	for (const key of Reflect.ownKeys(value)) {
		const current = (value as Record<PropertyKey, unknown>)[key]
		if (current && (typeof current === 'object' || typeof current === 'function')) {
			deepFreeze(current, visiting)
		}
	}
	if (!Object.isFrozen(value)) Object.freeze(value)
	deepFrozenValues.add(value)
	return value
}
