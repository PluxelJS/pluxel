import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import type { ImportExpression } from 'oxc-parser'

export type ScanPackageViteConfigOptions = Readonly<{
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
	parseSync: (
		filename: string,
		source: string,
	) => { program: unknown; errors: readonly { message: string }[] }
	/** Verify bare config imports are declared in the package manifest. @default true */
	checkDirectDeps?: boolean
	/** Verify packages with `project.inlang/settings.json` declare `i18n: true` or `prepare-i18n`. @default true */
	checkI18nTask?: boolean
	/** Verify `pack.plugins` is not passed as a single call/object expression instead of an array. @default true */
	checkPackPluginsArray?: boolean
}>

/**
 * Scan a package's `vite.config.ts` (and transitive relative config helpers) via AST to detect:
 * - static runtime imports of built workspace packages, including in bundled dynamic helpers
 * - undeclared bare package imports in non-root package manifests (when `checkDirectDeps` is enabled)
 * - missing `prepare-i18n` / `i18n: true` task declarations alongside `project.inlang/settings.json`
 * - non-array `pack.plugins` shapes
 */
export async function scanPackageViteConfig(
	options: ScanPackageViteConfigOptions,
): Promise<string[]> {
	const {
		root,
		dir,
		isRoot,
		manifest,
		builtWorkspaceNames,
		parseSync,
		checkDirectDeps = true,
		checkI18nTask = true,
		checkPackPluginsArray = true,
	} = options
	const issues: string[] = []
	const viteConfigPath = resolve(dir, 'vite.config.ts')
	const hasInlang = checkI18nTask && existsSync(join(dir, 'project.inlang', 'settings.json'))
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
		if (checkPackPluginsArray && analysis.nonArrayPackPlugins) {
			issues.push(
				`${chain.join(' -> ')}: pack.plugins must be an array (for example plugins: [pluginPackage()])`,
			)
		}

		for (const specifier of analysis.configImports) {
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
					`${chain.join(' -> ')} statically imports built workspace package ${specifier}; Vite+ bundles relative helpers before compile tasks run. Load the compiled package inside lazyPackPlugins via import(import.meta.resolve(...)) or use pluginPackage() / pluxelApplication().`,
				)
			}
			if (checkDirectDeps && !isRoot && pkgName !== manifest.name && !declaredDeps.has(pkgName)) {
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
	configImports: Set<string>
	declaresI18nTask: boolean
	nonArrayPackPlugins: boolean
} {
	const configImports = new Set<string>()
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
				if (typeof source?.value === 'string') configImports.add(source.value)
			}
		}
		// A literal relative import() joins the config bundle even inside a lazy callback.
		// Bare package imports and runtime-resolved URLs remain deferred.
		if (type === 'ImportExpression') {
			const { source } = node as ImportExpression
			const specifier =
				source.type === 'Literal'
					? source.value
					: source.type === 'TemplateLiteral' && source.expressions.length === 0
						? source.quasis[0]?.value.cooked
						: undefined
			if (typeof specifier === 'string' && specifier.startsWith('.')) configImports.add(specifier)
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
		configImports,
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
