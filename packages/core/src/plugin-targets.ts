export const HOST_TARGETS = ['node', 'embedded', 'cloudflare'] as const

export type HostTarget = (typeof HOST_TARGETS)[number]

/** Read the optional `package.json#pluxel.targets` declaration. */
export function parsePluginTargets(value: unknown): readonly HostTarget[] | undefined {
	if (value === undefined) return undefined
	if (
		!Array.isArray(value) ||
		value.length === 0 ||
		new Set(value).size !== value.length ||
		!Array.from(value).every((target) => HOST_TARGETS.includes(target))
	) {
		throw new TypeError(
			`pluxel.targets must be a non-empty array of unique targets (node, embedded, cloudflare); received ${JSON.stringify(value)}.`,
		)
	}
	return Object.freeze([...value])
}

export function isCompatibleWithHostTarget(
	targets: readonly HostTarget[] | undefined,
	target: HostTarget,
): boolean {
	return targets === undefined || targets.includes(target)
}
