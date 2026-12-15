import { pluginDependencyIssues } from './rules/plugin-deps'
import type { WorkspacePackageJson } from '../workspace/package-json'

/** Generated address providers use the consuming application's shared Core identity registry. */
export function assertControlCorePeer(pkg: WorkspacePackageJson, packageJsonPath: string): void {
	const issues = pluginDependencyIssues(pkg, new Map(), true)
	if (issues.length > 0)
		throw new Error(
			`[pluxel:build] Invalid generated control dependency declarations in ${packageJsonPath}:\n${issues.map(({ message }) => message).join('\n')}\nRun pluxel lint --fix.`,
		)
}

export const controlEntry = (directory: string) => ({
	types: `${directory}/index.d.mts`,
	import: `${directory}/index.mjs`,
	default: `${directory}/index.mjs`,
})

export function assertPluginControlExports(
	pkg: WorkspacePackageJson,
	expected?: ReturnType<typeof controlEntry>,
): void {
	const marker = (pkg.pluxel as { control?: unknown } | undefined)?.control
	assertControlExport(pkg.exports, marker, 'exports', expected)
	assertControlExport(
		(pkg.publishConfig as { exports?: unknown } | undefined)?.exports,
		marker,
		'publishConfig.exports',
		expected,
	)
}

function controlDirectory(manifest: unknown): string | undefined {
	if (
		typeof manifest !== 'string' ||
		!manifest.startsWith('./') ||
		!manifest.endsWith('/control/manifest.json')
	)
		return undefined
	const segments = manifest.slice(2).split('/')
	if (segments.some((part) => !part || part === '.' || part === '..' || part.includes('\\')))
		return undefined
	return manifest.slice(0, -'/manifest.json'.length)
}

/** Lint can prove source collisions before the build selects its output directory. */
export function assertControlExport(
	value: unknown,
	marker: unknown,
	field: string,
	expected?: ReturnType<typeof controlEntry>,
): void {
	const previous = controlDirectory(marker)
	if (marker !== undefined && !previous)
		throw new Error('pluxel.control must name the generated control/manifest.json')
	const existing = (value as Record<string, unknown> | undefined)?.['./control']
	if (existing === undefined) return
	const target = (existing as { import?: unknown } | null)?.import
	const directory =
		typeof target === 'string' && target.endsWith('/index.mjs')
			? controlDirectory(target.slice(0, -'/index.mjs'.length) + '/manifest.json')
			: undefined
	const generated = expected ?? (!previous && directory ? controlEntry(directory) : undefined)
	for (const allowed of [generated, previous && controlEntry(previous)]) {
		// Node export conditions are ordered.
		if (allowed && JSON.stringify(existing) === JSON.stringify(allowed)) return
	}
	throw new Error(
		`${field}['./control'] belongs to the author; choose another export before enabling generated Plugin control materials`,
	)
}

/** Own the marked generated subpath, while preserving author root conditions and exports. */
export function addControlExport(
	value: unknown,
	entry: ReturnType<typeof controlEntry>,
	marker: unknown,
	field: string,
): Record<string, unknown> {
	const subpaths =
		value &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		Object.keys(value).some((key) => key.startsWith('.'))
	const exports: Record<string, unknown> =
		value === undefined ? {} : subpaths ? { ...(value as Record<string, unknown>) } : { '.': value }
	assertControlExport(value, marker, field, entry)
	return { ...exports, './control': entry }
}
