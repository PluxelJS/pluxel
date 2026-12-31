import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'pathe'
import { isRangeSubset, isValid, isValidRange, satisfies } from 'verkit'
import { parse, parseAllDocuments } from 'yaml'
import {
	applyCatalogSync,
	planCatalogSync,
	type CatalogSyncMatch,
} from '@pluxel-internal/pncat/sync'
import { dependencyPolicy } from '../../scripts/dependency-policy.mjs'
import { assertDevelopmentBinding, developmentSource, type DevelopmentSource } from './setup'

interface LockedCatalogEntry {
	specifier: string
	version: string
}

type LockedCatalogs = Record<string, Record<string, LockedCatalogEntry>>

const NPM_ALIAS_RE = /^npm:((?:@[^/\s]+\/)?[^@\s]+)@(.+)$/
const LOCKFILE_CATALOGS_RE = /(?:^|\r?\n)catalogs:\r?\n([\s\S]*?)(?=\r?\n[^\s#]|\s*$)/

function parsePolicySpecifier(specifier: string): { alias: string | undefined; range: string } {
	const match = NPM_ALIAS_RE.exec(specifier)
	if (match) return { alias: match[1], range: match[2]! }
	return { alias: undefined, range: specifier }
}

function readLockedCatalogs(root: string): LockedCatalogs {
	const lockPath = resolve(root, 'pnpm-lock.yaml')
	if (!existsSync(lockPath)) return {}
	try {
		const raw = readFileSync(lockPath, 'utf8')
		const sliced = LOCKFILE_CATALOGS_RE.exec(raw)
		let catalogs: unknown
		if (sliced) {
			try {
				const parsed = parse(`catalogs:\n${sliced[1]}`) as { catalogs?: unknown } | null
				catalogs = parsed?.catalogs
			} catch {
				catalogs = undefined
			}
		}
		if (catalogs === undefined && raw.includes('catalogs:')) {
			const docs = parseAllDocuments(raw).map((doc) => doc.toJS() as Record<string, unknown> | null)
			catalogs = docs.find((doc) => doc && typeof doc === 'object' && 'catalogs' in doc)?.catalogs
		}
		if (!catalogs || typeof catalogs !== 'object' || Array.isArray(catalogs)) return {}
		const result: LockedCatalogs = {}
		for (const [catalog, entries] of Object.entries(catalogs as Record<string, unknown>)) {
			if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue
			const map: Record<string, LockedCatalogEntry> = {}
			for (const [name, entry] of Object.entries(entries as Record<string, unknown>)) {
				if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
				const record = entry as Record<string, unknown>
				if (typeof record.specifier === 'string' && typeof record.version === 'string') {
					map[name] = { specifier: record.specifier, version: record.version }
				}
			}
			result[catalog] = map
		}
		return result
	} catch {
		return {}
	}
}

function createLockCatalogReader(root: string) {
	let loaded: LockedCatalogs | undefined
	return (catalog: string, name: string, declaredSpecifier: string): string | undefined => {
		loaded ??= readLockedCatalogs(root)
		const entry = loaded[catalog]?.[name]
		if (!entry || entry.specifier !== declaredSpecifier) return undefined
		return isValid(entry.version) ? entry.version : undefined
	}
}

export function isDependencyPolicySatisfied(
	entry: CatalogSyncMatch,
	readLockedVersion?: (
		catalog: string,
		name: string,
		declaredSpecifier: string,
	) => string | undefined,
): boolean {
	if (entry.current === entry.target) return true
	const current = parsePolicySpecifier(entry.current)
	const target = parsePolicySpecifier(entry.target)
	if (current.alias !== target.alias) return false
	if (!isValidRange(current.range) || !isValidRange(target.range)) return false
	if (isRangeSubset(current.range, target.range)) return true
	const locked = readLockedVersion?.(entry.catalog, entry.name, entry.current)
	return locked !== undefined && satisfies(locked, target.range)
}

export function readDependencyPolicy(
	source: DevelopmentSource = developmentSource(),
): Record<string, string> {
	if (source.kind === 'git')
		return dependencyPolicy(readFileSync(resolve(source.root, 'pnpm-workspace.yaml'), 'utf8'))
	const path = resolve(source.root, 'dist/resources/dependency-policy.json')
	const policy: unknown = JSON.parse(readFileSync(path, 'utf8'))
	if (
		!policy ||
		typeof policy !== 'object' ||
		Array.isArray(policy) ||
		Object.values(policy).some((range) => typeof range !== 'string')
	)
		throw new Error(`Invalid bundled dependency policy: ${path}`)
	return policy as Record<string, string>
}

export async function planWorkspaceDependencies(
	root: string,
	source = developmentSource(),
	switchCheckout = false,
	versions?: Record<string, string>,
	readLockedVersion = createLockCatalogReader(root),
) {
	assertDevelopmentBinding(root, source, undefined, switchCheckout)
	return planCatalogSync({
		root,
		command: 'vp exec pluxel pncat',
		versions: versions ?? readDependencyPolicy(source),
		configModule: resolve(
			source.root,
			source.kind === 'git' ? 'packages/cli/dist/pncat-config.mjs' : 'dist/pncat-config.mjs',
		),
		isSatisfied: (entry) => isDependencyPolicySatisfied(entry, readLockedVersion),
	})
}

export async function diagnoseWorkspaceDependencies(
	root: string,
	source = developmentSource(),
	switchCheckout = false,
	versions?: Record<string, string>,
) {
	const readLockedVersion = createLockCatalogReader(root)
	const plan = await planWorkspaceDependencies(
		root,
		source,
		switchCheckout,
		versions,
		readLockedVersion,
	)
	return [
		...plan.conflicts,
		...plan.changes.map((change) => {
			const catalog =
				change.field === 'catalog'
					? 'default'
					: change.field.startsWith('catalogs.')
						? change.field.slice('catalogs.'.length)
						: undefined
			const locked =
				catalog && change.before
					? readLockedVersion(catalog, change.name, change.before)
					: undefined
			const actual = change.before
				? locked
					? `${change.before} (locked ${locked})`
					: change.before
				: '(missing)'
			return `Dependency drift in ${change.file} (${change.field}.${change.name}): ${actual} → ${change.after}. Run pluxel workspace sync --root ${JSON.stringify(root)}, then install dependencies.`
		}),
	]
}

export async function syncWorkspaceDependencies(
	root: string,
	log: (...args: unknown[]) => void,
	source = developmentSource(),
) {
	const plan = await planWorkspaceDependencies(root, source)
	if (plan.conflicts.length > 0) throw new Error(plan.conflicts.join('\n'))
	await applyCatalogSync(plan)
	for (const change of plan.changes)
		log(
			`${change.file}: ${change.field}.${change.name}: ${change.before ?? '(missing)'} → ${change.after}`,
		)
	return plan.changes.length
}
