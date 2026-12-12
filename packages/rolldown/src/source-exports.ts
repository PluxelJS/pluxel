import { resolve } from 'node:path'

/** Check a package's conditional exports, including nested target conditions. */
export function hasExportCondition(value: unknown, condition: string): boolean {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false
	return Object.entries(value).some(
		([key, target]) => key === condition || hasExportCondition(target, condition),
	)
}

export function hasPluginSourceEntry(value: unknown): boolean {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false
	return Object.entries(value).some(
		([subpath, target]) => subpath.startsWith('.') && readSourceCondition(target) !== undefined,
	)
}

/** Source entries shared by package lowering and modules application output. */
export function readSourceExportEntries(
	value: unknown,
	packageRoot: string,
	error: (message: string) => never,
	explicitJavaScript = true,
	conditions?: readonly string[],
): Map<string, string> {
	const entries = new Map<string, string>()
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		error('[pluxel:plugin-package] package exports must be an explicit subpath map')
	}
	for (const [subpath, target] of Object.entries(value as Record<string, unknown>)) {
		if (subpath !== '.' && !subpath.startsWith('./'))
			error('[pluxel:plugin-package] package exports must be an explicit subpath map')
		// A known Plugin package also validates unconditional JS exports. Modules output
		// requires source opt-in for JS so built defaults do not become compilation inputs.
		const source = readSourceCondition(
			target,
			explicitJavaScript && (typeof target === 'string' || conditions !== undefined),
			conditions,
		)
		if (!source) continue
		if (!source.startsWith('./'))
			error(`[pluxel:plugin-package] public source export must be package-relative: ${subpath}`)
		entries.set(subpath, resolve(packageRoot, source))
	}
	return entries
}

export function readSourceCondition(
	value: unknown,
	explicitSource = false,
	conditions?: readonly string[],
): string | undefined {
	if (typeof value === 'string') {
		if (/\.d\.[cm]?tsx?$/.test(value)) return undefined
		const extension = explicitSource ? /\.(?:[cm]?[jt]s|[jt]sx)$/ : /\.(?:[cm]?ts|tsx)$/
		return extension.test(value) ? value : undefined
	}
	if (!value || typeof value !== 'object') return undefined
	if (Array.isArray(value)) {
		if (!conditions) return undefined
		for (const item of value) {
			const nested = readSourceCondition(item, explicitSource, conditions)
			if (nested) return nested
		}
		return undefined
	}
	const record = value as Record<string, unknown>
	for (const key of ['@pluxel/hmr', '@pluxel/source', 'development']) {
		const nested = readSourceCondition(record[key], true, conditions)
		if (nested) return nested
	}
	const keys = conditions
		? Object.keys(record).filter((key) => conditions.includes(key))
		: ['import', 'default']
	for (const key of keys) {
		const nested = readSourceCondition(record[key], explicitSource, conditions)
		if (nested) return nested
	}
	return undefined
}
