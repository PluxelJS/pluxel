import { existsSync } from 'node:fs'
import { copyFile, cp, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import {
	packLocalPackages,
	resolveLocalPublishClosure,
	type PackedLocalPackage,
} from '../../../../scripts/pack-local-packages.mjs'

const workspaceRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const packagesRoot = join(workspaceRoot, 'packages')

export type PublishedWorkspaceOptions = Readonly<{
	/** Replace @pluxel/workbench/dist/public with a minimal stub when Shell assets are not under test. */
	stubWorkbenchPublic?: boolean
	/** Copy `dist/control` instead of symlinking it when `openControlMaterial` verifies package-root containment. */
	copyControl?: boolean
}>

type PackageManifest = {
	name: string
	version?: string
	exports?: unknown
	publishConfig?: { exports?: unknown }
	dependencies?: Record<string, string>
	peerDependencies?: Record<string, string>
	optionalDependencies?: Record<string, string>
	devDependencies?: Record<string, string>
	[key: string]: unknown
}

let catalogsPromise: Promise<Record<string, Record<string, string>>> | undefined

function loadCatalogs(): Promise<Record<string, Record<string, string>>> {
	catalogsPromise ??= readFile(join(workspaceRoot, 'pnpm-workspace.yaml'), 'utf8').then((raw) => {
		const parsed = parse(raw) as {
			catalog?: Record<string, string>
			catalogs?: Record<string, Record<string, string>>
		}
		return {
			...(parsed.catalog ? { default: parsed.catalog } : {}),
			...parsed.catalogs,
		}
	})
	return catalogsPromise
}

function resolveDependencyMap(
	map: Record<string, string> | undefined,
	catalogs: Record<string, Record<string, string>>,
	workspaceVersions: ReadonlyMap<string, string>,
): Record<string, string> | undefined {
	if (!map) return undefined
	const resolved: Record<string, string> = {}
	for (const [dep, spec] of Object.entries(map)) {
		if (spec.startsWith('catalog:')) {
			const catalogName = spec.slice('catalog:'.length) || 'default'
			resolved[dep] = catalogs[catalogName]?.[dep] ?? spec
		} else if (spec.startsWith('workspace:')) {
			const version = workspaceVersions.get(dep)
			if (!version) {
				resolved[dep] = spec
			} else if (spec === 'workspace:^') {
				resolved[dep] = `^${version}`
			} else if (spec === 'workspace:~') {
				resolved[dep] = `~${version}`
			} else {
				resolved[dep] = version
			}
		} else {
			resolved[dep] = spec
		}
	}
	return resolved
}

async function symlinkDistEntriesExcept(
	sourceDist: string,
	targetDist: string,
	skipNames: ReadonlySet<string>,
): Promise<void> {
	await mkdir(targetDist, { recursive: true })
	const entries = await readdir(sourceDist, { withFileTypes: true })
	await Promise.all(
		entries
			.filter((entry) => !skipNames.has(entry.name) && !entry.name.endsWith('.map'))
			.map((entry) =>
				symlink(
					join(sourceDist, entry.name),
					join(targetDist, entry.name),
					entry.isDirectory() ? 'dir' : 'file',
				),
			),
	)
}

/**
 * Install published views of built workspace packages into `<root>/node_modules`.
 *
 * Each linked package exposes `publishConfig.exports ?? exports` (omitting `@pluxel/source` and
 * `@pluxel/hmr`) and resolves `catalog:` / `workspace:` specs so Rolldown resolves built `dist/`
 * and verified `dist/control/` sidecars instead of compiling monorepo framework sources through
 * cold TS7 builds.
 */
export async function linkPublishedWorkspacePackages(
	root: string,
	names: readonly string[],
	options: PublishedWorkspaceOptions = {},
): Promise<void> {
	const [catalogs, entries] = await Promise.all([
		loadCatalogs(),
		Promise.all(
			names.map(async (name) => {
				const sourceRoot = join(packagesRoot, name)
				const manifest = JSON.parse(
					await readFile(join(sourceRoot, 'package.json'), 'utf8'),
				) as PackageManifest
				return { name, sourceRoot, manifest }
			}),
		),
	])
	const linkedPackageNames = new Set(entries.map((entry) => entry.manifest.name))
	const workspaceVersions = new Map(
		entries
			.filter((entry) => typeof entry.manifest.version === 'string')
			.map((entry) => [entry.manifest.name, entry.manifest.version!]),
	)
	const linkedScopes = new Set(
		[...linkedPackageNames]
			.filter((name) => name.startsWith('@'))
			.map((name) => name.split('/', 1)[0]!),
	)

	await Promise.all(
		entries.map(async ({ name, sourceRoot, manifest }) => {
			const targetDir = join(root, 'node_modules', manifest.name)
			await mkdir(targetDir, { recursive: true })

			const { publishConfig, devDependencies: _devDependencies, ...rest } = manifest
			const publishedManifest = {
				...rest,
				exports: publishConfig?.exports ?? manifest.exports,
				dependencies: resolveDependencyMap(manifest.dependencies, catalogs, workspaceVersions),
				peerDependencies: resolveDependencyMap(
					manifest.peerDependencies,
					catalogs,
					workspaceVersions,
				),
				optionalDependencies: resolveDependencyMap(
					manifest.optionalDependencies,
					catalogs,
					workspaceVersions,
				),
			}
			await writeFile(join(targetDir, 'package.json'), JSON.stringify(publishedManifest))

			const sourceDist = join(sourceRoot, 'dist')
			const targetDist = join(targetDir, 'dist')
			if (existsSync(sourceDist)) {
				const skipWorkbenchPublic = name === 'workbench' && options.stubWorkbenchPublic === true
				const isolateWorkbenchImporters =
					name === 'services' && linkedPackageNames.has('@pluxel/workbench')
				const copyControlDir =
					(options.copyControl === true || isolateWorkbenchImporters) &&
					existsSync(join(sourceDist, 'control'))
				if (!skipWorkbenchPublic && !copyControlDir && !isolateWorkbenchImporters) {
					// Symlink `dist/` directly so fixtures avoid copying built artifacts or forcing fspy
					// to read and track every file in `packages/services/dist/**`.
					await symlink(sourceDist, targetDist, 'dir')
				} else {
					const skip = new Set<string>()
					if (skipWorkbenchPublic) skip.add('public')
					if (copyControlDir) skip.add('control')
					const localizedFiles: string[] = []
					if (isolateWorkbenchImporters) {
						// Keep Services entries that import `@pluxel/workbench` physically inside `targetDist`
						// so Rolldown resolves the published `@pluxel/workbench` view instead of monorepo `@pluxel/source`.
						for (const file of ['preset.mjs', 'plugins.mjs']) {
							if (existsSync(join(sourceDist, file))) {
								skip.add(file)
								localizedFiles.push(file)
							}
						}
					}
					await symlinkDistEntriesExcept(sourceDist, targetDist, skip)
					if (skipWorkbenchPublic) {
						const stubPublic = join(targetDist, 'public')
						await mkdir(stubPublic, { recursive: true })
						await writeFile(
							join(stubPublic, 'index.html'),
							'<!doctype html><title>workbench-stub</title>\n',
						)
					}
					if (copyControlDir) {
						await cp(join(sourceDist, 'control'), join(targetDist, 'control'), { recursive: true })
					}
					await Promise.all(
						localizedFiles.map((file) => copyFile(join(sourceDist, file), join(targetDist, file))),
					)
				}
			}

			const sourceModules = join(sourceRoot, 'node_modules')
			const targetModules = join(targetDir, 'node_modules')
			if (!existsSync(sourceModules)) return
			if (name === 'core') {
				await symlink(sourceModules, targetModules, 'dir')
				return
			}
			await mkdir(targetModules, { recursive: true })
			const moduleEntries = await readdir(sourceModules, { withFileTypes: true })
			await Promise.all(
				moduleEntries.map(async (item) => {
					if (item.name.startsWith('.')) return
					const src = join(sourceModules, item.name)
					const dst = join(targetModules, item.name)
					if (item.name.startsWith('@') && linkedScopes.has(item.name)) {
						const scopedChildren = await readdir(src)
						await mkdir(dst, { recursive: true })
						await Promise.all(
							scopedChildren
								.filter((child) => !linkedPackageNames.has(`${item.name}/${child}`))
								.map((child) => symlink(join(src, child), join(dst, child), 'dir')),
						)
						return
					}
					if (linkedPackageNames.has(item.name)) return
					await mkdir(dirname(dst), { recursive: true })
					await symlink(src, dst, 'dir')
				}),
			)
		}),
	)
}

/**
 * Pack local workspace packages and only their non-optional publish closure in parallel without
 * scanning sibling `plugins/**` or `projects/**` manifests.
 */
export async function packRequiredLocalPackages(
	roots: readonly string[],
	options: Readonly<{ outDir: string; concurrency?: number }>,
): Promise<PackedLocalPackage[]> {
	const closure = await resolveLocalPublishClosure(roots)
	const byName = new Map(closure.map((entry) => [entry.name, entry]))
	const required = new Set<string>()
	const queue = [...roots]
	while (queue.length > 0) {
		const name = queue.shift()!
		if (required.has(name)) continue
		const entry = byName.get(name)
		if (!entry) throw new Error(`Unknown local publish package: ${name}`)
		required.add(name)
		const manifest = entry.manifest as {
			dependencies?: Record<string, string>
			optionalDependencies?: Record<string, string>
			peerDependencies?: Record<string, string>
			peerDependenciesMeta?: Record<string, { optional?: boolean }>
		}
		for (const dep of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
			if (byName.has(dep) && !required.has(dep)) queue.push(dep)
		}
		for (const dep of Object.keys(manifest.peerDependencies ?? {})) {
			if (
				byName.has(dep) &&
				!required.has(dep) &&
				manifest.peerDependenciesMeta?.[dep]?.optional !== true
			) {
				queue.push(dep)
			}
		}
	}
	return packLocalPackages([...required].sort(), {
		outDir: options.outDir,
		includeClosure: false,
		concurrency: options.concurrency ?? 4,
	})
}
