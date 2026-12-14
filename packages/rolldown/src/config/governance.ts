import { existsSync, statSync } from 'node:fs'
import { glob, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'

export type CheckPluxelWorkspaceOptions = Readonly<{
	/** Additional workspace patterns beyond the standard layout (`host`, `host/web`, `packages/*`, `plugins/*`). */
	additionalPatterns?: readonly string[]
}>

/**
 * Verify a Pluxel workspace's catalogs, layout, library boundaries, cold-checkout `vite.config.ts`
 * imports, direct config devDependencies, i18n task consistency, and `pack.plugins` shape.
 * Returns the number of package roots checked.
 */
export async function checkPluxelWorkspace(
	root: string,
	options: CheckPluxelWorkspaceOptions = {},
): Promise<number> {
	const [{ loadWorkspaceInfo, readRawManifest, declaresConcretePlugin }, { parse }, { parseSync }] =
		await Promise.all([
			import('@pluxel/rolldown/internal/workspace'),
			import('yaml'),
			import('oxc-parser'),
		])
	const workspace = await loadWorkspaceInfo(root)
	root = workspace.root
	const errors: string[] = []
	if (Object.keys(workspace.manifest.dependencies ?? {}).length > 0)
		errors.push('the root package must not own runtime dependencies; declare them in each consumer')
	if (workspace.manifest.devDependencies?.['@pluxel/cli'] === undefined)
		errors.push('the root package must install @pluxel/cli for bundled catalog management')
	if (!existsSync(resolve(root, 'pncat.config.ts')))
		errors.push('workspace is missing pncat.config.ts')

	const required = [
		'host',
		'host/web',
		'packages/*',
		'plugins/*',
		...(options.additionalPatterns ?? []),
	]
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

	const members = workspace.packageDirs
		.filter((dir) => dir !== workspace.root)
		.map((dir) => ({ dir, manifest: readRawManifest(join(dir, 'package.json')).data }))
	const packages = [{ dir: root, manifest: workspace.manifest }, ...members]
	const names = new Set(packages.map(({ manifest }) => manifest.name))
	const builtWorkspaceNames = new Set(
		members
			.filter(({ manifest }) => typeof manifest.scripts?.build === 'string' && manifest.name)
			.map(({ manifest }) => manifest.name!),
	)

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
	for (const issues of await Promise.all(
		libraries.map(({ dir }) => checkLibrary(root, dir, parseSync, declaresConcretePlugin)),
	)) {
		errors.push(...issues)
	}

	for (const pkg of packages) {
		const issues = await checkPackageViteConfig({
			root,
			dir: pkg.dir,
			isRoot: pkg.dir === root,
			manifest: pkg.manifest,
			builtWorkspaceNames,
			parseSync,
		})
		errors.push(...issues)
	}

	if (errors.length > 0) throw new Error(`Workspace governance failed:\n- ${errors.join('\n- ')}`)
	return packages.length
}

async function checkLibrary(
	root: string,
	dir: string,
	parseSync: typeof import('oxc-parser').parseSync,
	declaresConcretePlugin: (program: { type: 'Program'; body: readonly unknown[] }) => boolean,
): Promise<string[]> {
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

async function checkPackageViteConfig(options: {
	root: string
	dir: string
	isRoot: boolean
	manifest: {
		name?: string
		dependencies?: Record<string, string>
		devDependencies?: Record<string, string>
		peerDependencies?: Record<string, string>
	}
	builtWorkspaceNames: ReadonlySet<string>
	parseSync: typeof import('oxc-parser').parseSync
}): Promise<string[]> {
	const { root, dir, isRoot, manifest, builtWorkspaceNames, parseSync } = options
	const issues: string[] = []
	const viteConfigPath = resolve(dir, 'vite.config.ts')
	const hasInlang = existsSync(join(dir, 'project.inlang', 'settings.json'))
	if (!statSync(viteConfigPath, { throwIfNoEntry: false })?.isFile()) {
		if (hasInlang && !isRoot) {
			issues.push(
				`${relative(root, dir)} contains project.inlang/settings.json but has no vite.config.ts declaring prepare-i18n`,
			)
		}
		return issues
	}

	const declaredDeps = new Set([
		...Object.keys(manifest.dependencies ?? {}),
		...Object.keys(manifest.devDependencies ?? {}),
		...Object.keys(manifest.peerDependencies ?? {}),
	])
	const seen = new Set<string>()
	const stack: Array<[string, string[]]> = [[viteConfigPath, [relative(root, viteConfigPath)]]]
	let declaresI18nTask = false

	while (stack.length > 0) {
		const [filePath, chain] = stack.pop()!
		if (seen.has(filePath)) continue
		seen.add(filePath)
		const source = await readFile(filePath, 'utf8')
		const parsed = parseSync(filePath, source)
		if (parsed.errors.length > 0) {
			issues.push(
				`${relative(root, filePath)}: config scan failed: ${parsed.errors.map((e) => e.message).join('; ')}`,
			)
			continue
		}

		const analysis = analyzeConfigProgram(parsed.program)
		if (analysis.declaresI18nTask) declaresI18nTask = true
		if (analysis.nonArrayPackPlugins) {
			issues.push(
				`${chain.join(' -> ')}: pack.plugins must be an array (for example plugins: [pluginPackage()])`,
			)
		}

		for (const specifier of analysis.staticRuntimeImports) {
			if (specifier.startsWith('.')) {
				const target = resolveRelativeConfigModule(filePath, specifier)
				if (target) stack.push([target, [...chain, relative(root, target)]])
				continue
			}
			if (specifier.startsWith('node:')) continue
			const pkgName = readBarePackageName(specifier)
			if (!pkgName) continue
			if (builtWorkspaceNames.has(pkgName)) {
				issues.push(
					`${chain.join(' -> ')} statically imports built workspace package ${specifier}; Vite+ loads all workspace vite.config.ts files before compile tasks run (lazy-load via lazyPlugins / lazyPackPlugins)`,
				)
			}
			if (!isRoot && pkgName !== manifest.name && !declaredDeps.has(pkgName)) {
				issues.push(
					`${chain.join(' -> ')} imports ${specifier} without declaring ${pkgName} in ${relative(root, join(dir, 'package.json'))}`,
				)
			}
		}
	}

	if (hasInlang && !isRoot && !declaresI18nTask) {
		issues.push(
			`${relative(root, viteConfigPath)}: package has project.inlang/settings.json but does not declare i18n: true or a 'prepare-i18n' task`,
		)
	}
	return issues
}

function analyzeConfigProgram(program: unknown): {
	staticRuntimeImports: string[]
	declaresI18nTask: boolean
	nonArrayPackPlugins: boolean
} {
	const staticRuntimeImports = new Set<string>()
	let declaresI18nTask = false
	let nonArrayPackPlugins = false

	const visit = (node: unknown): void => {
		if (!node || typeof node !== 'object') return
		if (Array.isArray(node)) {
			for (const item of node) visit(item)
			return
		}
		const record = node as Record<string, unknown>
		const type = record.type
		if (
			type === 'ImportDeclaration' ||
			type === 'ExportNamedDeclaration' ||
			type === 'ExportAllDeclaration'
		) {
			if (record.importKind !== 'type' && record.exportKind !== 'type') {
				const source = record.source as { value?: unknown } | null | undefined
				if (typeof source?.value === 'string') staticRuntimeImports.add(source.value)
			}
		}
		if (type === 'Property') {
			const keyName = propertyKeyName(record.key)
			if (keyName === 'prepare-i18n') {
				declaresI18nTask = true
			} else if (
				keyName === 'i18n' &&
				(record.value as { type?: unknown; value?: unknown } | undefined)?.type === 'Literal' &&
				(record.value as { value?: unknown }).value === true
			) {
				declaresI18nTask = true
			} else if (keyName === 'pack') {
				checkPackPluginsShape(record.value)
			}
		}
		for (const [key, value] of Object.entries(record)) {
			if (key === 'start' || key === 'end' || key === 'loc' || key === 'span') continue
			if (value && typeof value === 'object') visit(value)
		}
	}

	const checkPackPluginsShape = (value: unknown): void => {
		if (!value || typeof value !== 'object') return
		const record = value as Record<string, unknown>
		if (record.type === 'ArrayExpression' && Array.isArray(record.elements)) {
			for (const element of record.elements) checkPackPluginsShape(element)
			return
		}
		if (record.type !== 'ObjectExpression' || !Array.isArray(record.properties)) return
		for (const prop of record.properties) {
			if (!prop || typeof prop !== 'object') continue
			const propRecord = prop as Record<string, unknown>
			if (propRecord.type !== 'Property' || propertyKeyName(propRecord.key) !== 'plugins') continue
			const propVal = propRecord.value as { type?: unknown } | undefined
			if (
				propVal?.type === 'CallExpression' ||
				propVal?.type === 'ObjectExpression' ||
				propVal?.type === 'NewExpression'
			) {
				nonArrayPackPlugins = true
			}
		}
	}

	visit(program)
	return {
		staticRuntimeImports: [...staticRuntimeImports],
		declaresI18nTask,
		nonArrayPackPlugins,
	}
}

function propertyKeyName(key: unknown): string | undefined {
	if (!key || typeof key !== 'object') return undefined
	const record = key as { type?: unknown; name?: unknown; value?: unknown }
	if (record.type === 'Identifier' && typeof record.name === 'string') return record.name
	if (record.type === 'Literal' && typeof record.value === 'string') return record.value
	return undefined
}

function readBarePackageName(specifier: string): string | undefined {
	if (
		!specifier ||
		specifier.startsWith('.') ||
		specifier.startsWith('/') ||
		specifier.startsWith('#')
	)
		return undefined
	const parts = specifier.split('/')
	if (specifier.startsWith('@')) {
		return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : undefined
	}
	return parts[0]
}

function resolveRelativeConfigModule(importer: string, specifier: string): string | undefined {
	const base = resolve(dirname(importer), specifier)
	const candidates = [
		base,
		`${base}.ts`,
		`${base}.mts`,
		`${base}.js`,
		`${base}.mjs`,
		resolve(base, 'index.ts'),
		resolve(base, 'index.mts'),
		resolve(base, 'index.js'),
		resolve(base, 'index.mjs'),
	]
	return candidates.find((candidate) => statSync(candidate, { throwIfNoEntry: false })?.isFile())
}
