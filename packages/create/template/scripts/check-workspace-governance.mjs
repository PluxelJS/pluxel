import { existsSync } from 'node:fs'
import { glob, readFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { parseSync } from 'vite-plus'
import { parse } from 'yaml'
import { declaresConcretePlugin, loadWorkspaceInfo } from '@pluxel/rolldown/workspace/info'

const root = resolve(import.meta.dirname, '..')
const errors = []
const workspace = await loadWorkspaceInfo(root)
if (Object.keys(workspace.manifest.dependencies ?? {}).length > 0)
	errors.push('the root package must not own runtime dependencies; declare them in each consumer')
if (workspace.manifest.devDependencies?.['@pluxel/cli'] === undefined)
	errors.push('the root package must install @pluxel/cli for bundled catalog management')
if (!existsSync(resolve(root, 'pncat.config.ts')))
	errors.push('workspace is missing pncat.config.ts')

const required = ['host', 'host/web', 'packages/*', 'plugins/*']
for (const container of ['apps', 'projects']) {
	if (existsSync(resolve(root, container))) required.push(`${container}/*`)
}
for (const pattern of required) {
	if (!workspace.patterns.includes(pattern)) errors.push(`workspace is missing ${pattern}`)
}

const { catalog, catalogs } = parse(await readFile(resolve(root, 'pnpm-workspace.yaml'), 'utf8'))
const catalogEntries = new Map()
for (const [group, entries] of [['default', catalog], ...Object.entries(catalogs ?? {})]) {
	for (const name of Object.keys(entries ?? {})) {
		if (catalogEntries.has(name)) errors.push(`duplicate catalog entry: ${name}`)
		catalogEntries.set(name, group === 'default' ? 'catalog:' : `catalog:${group}`)
	}
}
if (catalogEntries.size === 0) errors.push('pnpm-workspace.yaml must define catalogs')

const packages = await Promise.all(
	[...new Set([root, ...workspace.packageDirs])].map(async (dir) => ({
		dir,
		manifest: JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')),
	})),
)
const names = new Set(packages.map(({ manifest }) => manifest.name))
for (const { dir, manifest } of packages) {
	const file = relative(root, join(dir, 'package.json'))
	for (const field of [
		'dependencies',
		'devDependencies',
		'optionalDependencies',
		'peerDependencies',
	]) {
		for (const [name, specifier] of Object.entries(manifest[field] ?? {})) {
			const expected = catalogEntries.get(name)
			if (expected && specifier !== expected)
				errors.push(`${file}: ${field}.${name} must use ${expected}`)
			if (!expected && !names.has(name))
				errors.push(`${file}: ${field}.${name} must be governed by a catalog`)
		}
	}
}
const libraries = packages.filter(({ dir }) => relative(root, dir).split(sep)[0] === 'packages')
for (const issues of await Promise.all(libraries.map(({ dir }) => checkLibrary(dir)))) {
	errors.push(...issues)
}

async function checkLibrary(dir) {
	const issues = []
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

if (errors.length > 0) {
	console.error(`Workspace governance failed:\n- ${errors.join('\n- ')}`)
	process.exitCode = 1
} else {
	console.info(`Workspace governance passed for ${packages.length} package roots`)
}
