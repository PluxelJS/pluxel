import { compareStrings } from './compare'

/** Produce the list of required context names recorded in a command descriptor. */
export function normalizeRequiredContexts(
	value: unknown,
	path: string,
): readonly string[] | undefined {
	if (value === undefined) return undefined
	if (!Array.isArray(value)) throw new TypeError(`Expected an array at ${path}.requiredContexts`)
	const names = new Set<string>()
	for (const name of value) {
		if (typeof name !== 'string' || !name || name !== name.trim())
			throw new TypeError(`Expected a nonempty context name at ${path}.requiredContexts`)
		names.add(name)
	}
	return names.size > 0 ? [...names].sort(compareStrings) : undefined
}

/** Wire metadata is already canonical so the values checked are the values used to hash. */
export function assertRequiredContexts(value: unknown, path: string): void {
	const normalized = normalizeRequiredContexts(value, path)
	if (value === undefined) return
	if (
		!normalized ||
		!Array.isArray(value) ||
		value.length !== normalized.length ||
		normalized.some((name, index) => name !== value[index])
	)
		throw new TypeError(`Expected sorted unique context names at ${path}.requiredContexts`)
}
