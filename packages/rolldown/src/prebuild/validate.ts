import { isPrebuildKey } from '@pluxel/core/internal'
import type { PluxelPrebuildContributor } from './types'

export function validatePrebuildContributors(
	contributors: readonly PluxelPrebuildContributor[] | undefined,
	label = '[pluxel:prebuild] prebuild',
): readonly PluxelPrebuildContributor[] | undefined {
	if (contributors === undefined) return undefined
	if (!Array.isArray(contributors)) {
		throw new TypeError(`${label} must be an array of PluxelPrebuildContributor objects`)
	}
	const seenIds = new Set<string>()
	const validated: PluxelPrebuildContributor[] = []
	for (let index = 0; index < contributors.length; index++) {
		const item = contributors[index]
		if (!item || typeof item !== 'object' || Array.isArray(item)) {
			throw new TypeError(`${label}[${index}] must be a contributor object`)
		}
		if (typeof item.name !== 'string' || !item.name.trim()) {
			throw new TypeError(`${label}[${index}].name must be a non-empty string`)
		}
		if (!isPrebuildKey(item.key)) {
			throw new TypeError(
				`${label}[${index}] (${item.name}) requires a PrebuildKey created with definePrebuild()`,
			)
		}
		if (typeof item.build !== 'function') {
			throw new TypeError(`${label}[${index}] (${item.name}) build must be a function`)
		}
		if (seenIds.has(item.key.id)) {
			throw new TypeError(`${label} contains duplicate contributor for key "${item.key.id}"`)
		}
		seenIds.add(item.key.id)
		validated.push(item)
	}
	return validated.length === 0 ? undefined : Object.freeze(validated)
}
