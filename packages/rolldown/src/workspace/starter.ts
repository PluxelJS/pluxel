import { existsSync, statSync } from 'node:fs'
import { glob, readFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { parse } from 'yaml'
import { declaresConcretePlugin } from '../compiler/plugin-ast'
import { loadWorkspaceInfo, type WorkspaceInfo } from './info'
import { readRawManifest } from './manifest'

function workspaceMembers(workspace: WorkspaceInfo) {
	return workspace.packageDirs
		.filter((dir) => dir !== workspace.root)
		.map((dir) => ({ dir, manifest: readRawManifest(join(dir, 'package.json')).data }))
}

/** Select test scripts from pnpm members, preserving package-specific commands and hooks. */
export async function workspaceTestTasks(root: string): Promise<string[]> {
	const tasks: string[] = []
	for (const { dir, manifest } of workspaceMembers(await loadWorkspaceInfo(root))) {
		const { name, scripts } = manifest
		if (!scripts?.test) continue
		if (!name) throw new Error(`Missing package name for test script in ${dir}/package.json`)
		const task =
			scripts.test === 'vp run check-tests' && !scripts.pretest && !scripts.posttest
				? 'check-tests'
				: 'test'
		tasks.push(`${name}#${task}`)
	}
	return tasks
}

/** Verify the starter's catalogs, layout and library boundaries and return the number of package roots checked. */
export async function checkStarterWorkspace(
	root: string,
	additionalPatterns: readonly string[] = [],
): Promise<number> {
	const workspace = await loadWorkspaceInfo(root)
	root = workspace.root
	const errors: string[] = []
	if (Object.keys(workspace.manifest.dependencies ?? {}).length > 0)
		errors.push('the root package must not own runtime dependencies; declare them in each consumer')
	if (workspace.manifest.devDependencies?.['@pluxel/cli'] === undefined)
		errors.push('the root package must install @pluxel/cli for bundled catalog management')
	if (!existsSync(resolve(root, 'pncat.config.ts')))
		errors.push('workspace is missing pncat.config.ts')

	const required = ['host', 'host/web', 'packages/*', 'plugins/*', ...additionalPatterns]
	for (const container of ['apps', 'projects']) {
		if (statSync(resolve(root, container), { throwIfNoEntry: false })?.isDirectory())
			required.push(`${container}/*`)
	}
	for (const pattern of required) {
		if (!workspace.patterns.includes(pattern)) errors.push(`workspace is missing ${pattern}`)
	}

	type Catalog = Record<string, string>
	const { catalog, catalogs } = parse(
		await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8'),
	) as {
		catalog?: Catalog
		catalogs?: Record<string, Catalog>
	}
	const entries = new Map<string, string>()
	for (const [group, catalogEntries] of [
		['default', catalog] as const,
		...Object.entries(catalogs ?? {}),
	]) {
		for (const name of Object.keys(catalogEntries ?? {})) {
			if (entries.has(name)) errors.push(`duplicate catalog entry: ${name}`)
			entries.set(name, group === 'default' ? 'catalog:' : `catalog:${group}`)
		}
	}
	if (entries.size === 0) errors.push('pnpm-workspace.yaml must define catalogs')
	const packages = [{ dir: root, manifest: workspace.manifest }, ...workspaceMembers(workspace)]
	const names = new Set(packages.map(({ manifest }) => manifest.name))
	for (const { dir, manifest } of packages) {
		const file = relative(root, join(dir, 'package.json'))
		for (const field of [
			'dependencies',
			'devDependencies',
			'optionalDependencies',
			'peerDependencies',
		] as const) {
			for (const [name, specifier] of Object.entries(manifest[field] ?? {})) {
				const expected = entries.get(name)
				if (expected && specifier !== expected)
					errors.push(`${file}: ${field}.${name} must use ${expected}`)
				if (!expected && !names.has(name))
					errors.push(`${file}: ${field}.${name} must be governed by a catalog`)
			}
		}
	}
	const libraries = packages.filter(({ dir }) => relative(root, dir).split(sep)[0] === 'packages')
	for (const issues of await Promise.all(libraries.map(({ dir }) => checkLibrary(root, dir))))
		errors.push(...issues)
	if (errors.length > 0) throw new Error(`Workspace governance failed:\n- ${errors.join('\n- ')}`)
	return packages.length
}

async function checkLibrary(root: string, dir: string) {
	const { parseSync } = await import('oxc-parser')
	const issues: string[] = []
	for await (const item of glob('src/**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}', {
		cwd: dir,
		withFileTypes: true,
		exclude(entry) {
			return (
				entry.isSymbolicLink() ||
				(entry.isDirectory() &&
					(entry.name === 'node_modules' ||
						existsSync(resolve(dir, entry.parentPath, entry.name, 'package.json'))))
			)
		},
	})) {
		if (!item.isFile() || /\.(?:d|test|spec|typecheck|type-probes)\.[cm]?[jt]sx?$/.test(item.name))
			continue
		const path = join(item.parentPath, item.name)
		const parsed = parseSync(path, await readFile(path, 'utf8'))
		if (parsed.errors.length > 0)
			issues.push(
				`${relative(root, path)}: ${parsed.errors.map(({ message }) => message).join('; ')}`,
			)
		else if (declaresConcretePlugin(parsed.program))
			issues.push(
				`${relative(root, path)} declares a concrete @Plugin; move it to plugins/ or a domain-specific plugin container such as platforms/`,
			)
	}
	return issues
}
