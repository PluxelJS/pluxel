import { cloneJsonValue } from './json'
import type { CommandAnnotations } from '../types'

export function commandAnnotations(value: unknown): CommandAnnotations {
	const candidate = cloneJsonValue(value)
	if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
		throw new TypeError('Expected command annotations object')
	for (const [key, entry] of Object.entries(candidate)) {
		const valid = ['readOnly', 'destructive', 'idempotent', 'deprecated'].includes(key)
			? typeof entry === 'boolean'
			: key === 'title'
				? typeof entry === 'string' && !!entry.trim() && entry.length <= 256
				: key === 'tags' &&
					Array.isArray(entry) &&
					entry.length <= 32 &&
					entry.every((tag) => typeof tag === 'string' && !!tag.trim() && tag.length <= 128)
		if (!valid) throw new TypeError(`Invalid command annotation ${JSON.stringify(key)}`)
	}
	return candidate as CommandAnnotations
}
