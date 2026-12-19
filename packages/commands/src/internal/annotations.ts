import { cloneJsonValue } from './json'
import type { CommandAnnotations, PublishedCommandAnnotations } from '../types'

const validEffects = new Set(['read', 'write', 'destructive'])

export function commandAnnotations(
	value: unknown,
	requiredEffect: true,
): PublishedCommandAnnotations
export function commandAnnotations(value: unknown, requiredEffect?: false): CommandAnnotations
export function commandAnnotations(value: unknown, requiredEffect?: boolean): CommandAnnotations
export function commandAnnotations(value: unknown, requiredEffect = false): CommandAnnotations {
	const candidate = cloneJsonValue(value)
	if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
		throw new TypeError('Expected command annotations object')
	const record = candidate as Record<string, unknown>
	for (const [key, entry] of Object.entries(record)) {
		const valid =
			key === 'effect'
				? typeof entry === 'string' && validEffects.has(entry)
				: key === 'idempotent' || key === 'deprecated'
					? typeof entry === 'boolean'
					: false
		if (!valid) throw new TypeError(`Invalid command annotation ${JSON.stringify(key)}`)
	}
	if (requiredEffect && record.effect === undefined) {
		throw new TypeError('Published command annotations require effect')
	}
	if (record.effect === 'read' && record.idempotent !== undefined) {
		throw new TypeError('Read commands cannot declare annotations.idempotent')
	}
	return record as CommandAnnotations
}
