import type { PrebuildKey } from '@pluxel/core'
import type { PluxelPackagePrebuildContributor, PluxelPrebuildContributor } from './types'

const PREBUILD_KEY_MARKER = Symbol.for('@pluxel/core/prebuild-key')
const PREBUILD_ID_PATTERN = /^[@A-Za-z0-9][A-Za-z0-9._/@:-]{0,255}$/

/**
 * Config-safe PrebuildKey check without a static runtime import of `@pluxel/core/internal`
 * (so `@pluxel/rolldown/config` stays evaluable by Vite+ before workspace packages compile).
 */
function hasPrebuildKeyShape(value: unknown): value is PrebuildKey<unknown> {
	if (!value || typeof value !== 'object') return false
	if (Reflect.get(value, PREBUILD_KEY_MARKER) !== true) return false
	const candidate = value as Partial<PrebuildKey<unknown>>
	return (
		typeof candidate.id === 'string' &&
		PREBUILD_ID_PATTERN.test(candidate.id) &&
		typeof candidate.parse === 'function' &&
		typeof candidate.entry === 'function'
	)
}

function validateContributorList<
	T extends PluxelPrebuildContributor | PluxelPackagePrebuildContributor,
>(contributors: readonly T[] | undefined, label: string): readonly T[] | undefined {
	if (contributors === undefined) return undefined
	if (!Array.isArray(contributors)) {
		throw new TypeError(`${label} must be an array of contributor objects`)
	}
	const seenIds = new Set<string>()
	const validated: T[] = []
	for (let index = 0; index < contributors.length; index++) {
		const item = contributors[index]
		if (!item || typeof item !== 'object' || Array.isArray(item)) {
			throw new TypeError(`${label}[${index}] must be a contributor object`)
		}
		if (typeof item.name !== 'string' || !item.name.trim()) {
			throw new TypeError(`${label}[${index}].name must be a non-empty string`)
		}
		if (!hasPrebuildKeyShape(item.key)) {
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

export function validatePrebuildContributors(
	contributors: readonly PluxelPrebuildContributor[] | undefined,
	label = '[pluxel:prebuild] prebuild',
): readonly PluxelPrebuildContributor[] | undefined {
	return validateContributorList(contributors, label)
}

export function validatePackagePrebuildContributors(
	contributors: readonly PluxelPackagePrebuildContributor[] | undefined,
	label = '[pluxel:plugin-package] prebuild',
): readonly PluxelPackagePrebuildContributor[] | undefined {
	return validateContributorList(contributors, label)
}
