export const HOST_TARGETS = ['node', 'embedded', 'cloudflare'] as const

export type HostTarget = (typeof HOST_TARGETS)[number]

export const HOST_CATALOG_MODES = ['fixed', 'open'] as const

export type HostCatalogMode = (typeof HOST_CATALOG_MODES)[number]

export type HostRuntime = Readonly<{
	/** Execution platform selected by the Host entry point. */
	target: HostTarget
	/**
	 * Whether the plugin definition set is closed for this deployment (`'fixed'`)
	 * or open to dynamic sources / live HMR replacements (`'open'`).
	 */
	catalog: HostCatalogMode
}>

/**
 * Compile-time `import.meta.pluxel` facts injected by `pluxelVite` and `pluxelApplication`
 * for OXC constant folding and AST dead-branch pruning. Undefined in unbundled execution.
 */
export type PluxelImportMeta = HostRuntime

declare global {
	interface ImportMeta {
		readonly pluxel?: PluxelImportMeta
	}
}

export const DEFAULT_HOST_RUNTIME: HostRuntime = Object.freeze({
	target: 'node',
	catalog: 'open',
})

const hostRuntimeFields = new Set(['target', 'catalog'])

export function parseHostRuntime(value: unknown, label = '[core] runtime'): HostRuntime {
	if (
		!value ||
		typeof value !== 'object' ||
		Array.isArray(value) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(value))
	) {
		throw new TypeError(`${label} must be a plain object with target and catalog`)
	}
	const record = value as Record<string, unknown>
	for (const key of Reflect.ownKeys(record)) {
		if (typeof key !== 'string' || !hostRuntimeFields.has(key)) {
			throw new TypeError(`${label} includes unsupported "${String(key)}"`)
		}
		const descriptor = Object.getOwnPropertyDescriptor(record, key)!
		if (!descriptor.enumerable || !('value' in descriptor)) {
			throw new TypeError(`${label}.${key} must be an enumerable data property`)
		}
	}
	const { target, catalog } = record
	if (typeof target !== 'string' || !HOST_TARGETS.includes(target as HostTarget)) {
		throw new TypeError(`${label}.target must be one of node, embedded, or cloudflare`)
	}
	if (typeof catalog !== 'string' || !HOST_CATALOG_MODES.includes(catalog as HostCatalogMode)) {
		throw new TypeError(`${label}.catalog must be fixed or open`)
	}
	if (target === DEFAULT_HOST_RUNTIME.target && catalog === DEFAULT_HOST_RUNTIME.catalog) {
		return DEFAULT_HOST_RUNTIME
	}
	return Object.freeze({
		target: target as HostTarget,
		catalog: catalog as HostCatalogMode,
	})
}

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
