import { validRange } from 'semver'
import type { PluginDependencyMode } from '../../rolldown/plugins/pluginSemanticsPlugin'
import type { WorkspacePackageJson } from '../../workspace/package-json'
import type { RuleContext } from './types'

/** Build validates author-owned dependency roles and updates only compiled publication facts. */
export function pluginDependencyRule(pkg: WorkspacePackageJson, context: RuleContext) {
	const issues = pluginDependencyIssues(pkg, context.pluginUsages)
	if (issues.length > 0)
		throw new Error(
			`[pluxel:build] Invalid Plugin dependency declarations in ${context.packageJsonPath}:\n${issues.map(({ message }) => message).join('\n')}\nRun pluxel lint --fix in the Plugin package.`,
		)
	const manifestUpdate = syncPluginPackages(pkg, context.pluginUsages)
	return manifestUpdate
		? [
				`pluxel.pluginPackages updated (${Object.entries(manifestUpdate)
					.map(([name, mode]) => `${name}=${mode}`)
					.join(', ')})`,
			]
		: undefined
}

type DependencyIssue = {
	message: string
	/** Without an edit, the author must resolve the declaration. An omitted value removes a field. */
	edit?: { path: string[]; value?: string | boolean }
}

function publishableRange(value: unknown): value is string {
	if (typeof value !== 'string' || !value.trim()) return false
	if (/^catalog:[\w.-]*$/.test(value)) return true
	if (value.startsWith('workspace:')) {
		const range = value.slice('workspace:'.length)
		return range === '^' || range === '~' || Boolean(range && validRange(range))
	}
	return Boolean(validRange(value))
}

export function pluginDependencyIssues(
	pkg: WorkspacePackageJson,
	usages: ReadonlyMap<string, PluginDependencyMode>,
	control = false,
): DependencyIssue[] {
	const issues: DependencyIssue[] = []
	for (const field of [
		'peerDependencies',
		'dependencies',
		'optionalDependencies',
		'devDependencies',
		'peerDependenciesMeta',
	] as const) {
		if (pkg[field] !== undefined && !isRecord(pkg[field]))
			issues.push({ message: `${field}: expected an object in package.json` })
	}
	if (issues.length > 0) return issues
	const roles = new Map<string, PluginDependencyMode | 'control'>(usages)
	if (control && !roles.has('@pluxel/host')) roles.set('@pluxel/host', 'control')
	for (const [name, mode] of roles) {
		const peer = pkg.peerDependencies?.[name]
		if (typeof peer === 'string' && /^(?:link|file):/.test(peer)) {
			issues.push({
				message: `peerDependencies.${name}: ${peer} is a local install. Declare a compatible peer range explicitly.`,
			})
		} else if (typeof peer !== 'string' || !peer.trim()) {
			// A declared runtime range takes precedence over a development install (often a link).
			const runtimeRanges = new Set(
				[pkg.dependencies?.[name], pkg.optionalDependencies?.[name]].filter((v) => v !== undefined),
			)
			const range = runtimeRanges.size > 0 ? [...runtimeRanges][0] : pkg.devDependencies?.[name]
			const reusable = runtimeRanges.size <= 1 && publishableRange(range)
			issues.push({
				message: `peerDependencies.${name}: expected a declared ${mode === 'control' ? 'Host' : 'Plugin'} peer, actual ${String(peer ?? '<missing>')}. ${reusable ? `Use ${range}.` : 'Declare a compatible peer range explicitly.'}`,
				...(reusable && { edit: { path: ['peerDependencies', name], value: range } }),
			})
		}
		const install = pkg.optionalDependencies?.[name] ?? pkg.dependencies?.[name]
		if (
			(mode === 'optional' ||
				(mode === 'control' && pkg.peerDependenciesMeta?.[name]?.optional === true)) &&
			typeof install === 'string' &&
			pkg.devDependencies?.[name] === undefined
		) {
			issues.push({
				message: `devDependencies.${name}: keep ${install} available for authoring after moving the optional provider to peers`,
				edit: { path: ['devDependencies', name], value: install },
			})
		}
		for (const field of ['dependencies', 'optionalDependencies'] as const) {
			const value = pkg[field]?.[name]
			if (value !== undefined)
				issues.push({
					message: `${field}.${name}: expected absent for a shared Plugin dependency, actual ${value}`,
					edit: { path: [field, name] },
				})
		}
		const metadata = pkg.peerDependenciesMeta?.[name]
		if (metadata !== undefined && !isRecord(metadata)) {
			issues.push({ message: `peerDependenciesMeta.${name}: expected an object` })
			continue
		}
		const optional = metadata?.optional
		if (mode === 'control') {
			if (optional !== undefined && typeof optional !== 'boolean')
				issues.push({
					message: `peerDependenciesMeta.${name}.optional: expected a boolean for the Host peer`,
				})
			continue
		}
		if (mode === 'optional' ? optional !== true : optional !== undefined && optional !== false) {
			const path = ['peerDependenciesMeta', name]
			const removeEntry = mode === 'required' && metadata && Object.keys(metadata).length === 1
			issues.push({
				message: `peerDependenciesMeta.${name}.optional: expected ${mode === 'optional'}, actual ${String(optional ?? false)}`,
				edit: {
					path: removeEntry ? path : [...path, 'optional'],
					...(mode === 'optional' && { value: true }),
				},
			})
		}
	}
	return issues
}

function syncPluginPackages(
	pkg: WorkspacePackageJson,
	facts: RuleContext['pluginUsages'],
): Record<string, 'required' | 'optional'> | undefined {
	const next = Object.fromEntries(
		[...facts.entries()].sort(([a], [b]) => a.localeCompare(b)),
	) as Record<string, 'required' | 'optional'>
	const manifest = isRecord(pkg.pluxel) ? (pkg.pluxel as Record<string, unknown>) : {}
	const previous = isRecord(manifest.pluginPackages)
		? (manifest.pluginPackages as Record<string, unknown>)
		: {}
	if (recordsEqual(previous, next)) return undefined

	const updated = { ...manifest }
	if (Object.keys(next).length === 0) delete updated.pluginPackages
	else updated.pluginPackages = next
	if (Object.keys(updated).length === 0) delete pkg.pluxel
	else pkg.pluxel = updated
	return next
}

function recordsEqual(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
	const leftEntries = Object.entries(left).sort(([a], [b]) => a.localeCompare(b))
	const rightEntries = Object.entries(right).sort(([a], [b]) => a.localeCompare(b))
	return (
		leftEntries.length === rightEntries.length &&
		leftEntries.every(([key, value], index) => {
			const other = rightEntries[index]
			return other?.[0] === key && other[1] === value
		})
	)
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
