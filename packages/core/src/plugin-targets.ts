export const hostTargets = ['node', 'embedded', 'cloudflare'] as const

export type HostTarget = (typeof hostTargets)[number]

/** Read the optional `package.json#pluxel.targets` declaration. */
export function parsePluginTargets(value: unknown): readonly HostTarget[] | undefined {
	if (value === undefined) return undefined
	if (
		!Array.isArray(value) ||
		value.length === 0 ||
		new Set(value).size !== value.length ||
		!Array.from(value).every((target) => hostTargets.includes(target))
	) {
		throw new TypeError(
			`pluxel.targets must be a non-empty array of unique targets (node, embedded, cloudflare); received ${JSON.stringify(value)}.`,
		)
	}
	return value
}

export function isCompatibleWithTarget(
	targets: readonly HostTarget[] | undefined,
	target: HostTarget,
): boolean {
	return targets === undefined || targets.includes(target)
}
