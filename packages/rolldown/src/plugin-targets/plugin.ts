import { readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import {
	isCompatibleWithTarget,
	parsePluginTargets,
	type HostTarget,
} from '@pluxel/core/plugin-targets'
import { ResolverFactory } from 'oxc-resolver'
import { builtins, readPackageName } from '../plugin-artifact/node-module-imports'
import type { WorkspacePackageJson } from '../workspace/package-json'
import { readTargetImports, runtimeCodeFile, targetConditions } from './analysis'

type TargetResolveContext = {
	resolve(
		source: string,
		importer: string | undefined,
		options: { skipSelf: boolean },
	): Promise<{ id: string; external: boolean | 'absolute' } | null>
}

export function pluxelTargetsPlugin({ target }: { target: HostTarget }) {
	return createTargetsPlugin(target)
}

/** Modules delivery checks its external graph without bundling those files. */
export function createTargetsPlugin(
	target: HostTarget,
	externalize?: (specifier: string) => boolean,
) {
	const firstImporter = new Map<string, string>()
	const packages = new Map<string, WorkspacePackageJson | undefined>()
	const checkedPackages = new Set<WorkspacePackageJson>()
	const externalFiles = new Set<string>()
	const realPaths = new Map<string, string>()
	let importResolver: ResolverFactory
	let requireResolver: ResolverFactory

	function makeResolver(require: boolean) {
		const conditions = targetConditions[target].map((name) =>
			name === 'import' && require ? 'require' : name,
		)
		return new ResolverFactory({
			conditionNames: target === 'node' ? ['node-addons', 'production', ...conditions] : conditions,
			mainFields: target === 'embedded' ? ['browser', 'module', 'main'] : ['main'],
			extensions: ['.js', '.mjs', '.cjs', '.json', '.node', '.ts', '.mts', '.cts', '.tsx'],
		})
	}

	function moduleId(id: string): string {
		const file = id.split('?')[0]!
		if (!isAbsolute(file)) return file
		const cached = realPaths.get(file)
		if (cached) return cached
		let physical: string
		try {
			physical = realpathSync(file)
		} catch {
			return file
		}
		realPaths.set(file, physical)
		return physical
	}

	function packageOf(dir: string): WorkspacePackageJson | undefined {
		if (packages.has(dir)) return packages.get(dir)
		let manifest: WorkspacePackageJson | undefined
		try {
			manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
		} catch (error) {
			if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
				throw new Error(`Cannot read ${join(dir, 'package.json')}`, { cause: error })
			const parent = dirname(dir)
			if (parent !== dir) manifest = packageOf(parent)
		}
		packages.set(dir, manifest)
		return manifest
	}

	function chainTo(file: string): string {
		const chain = new Set<string>()
		let current: string | undefined = file
		while (current && !chain.has(current)) {
			chain.add(current)
			current = firstImporter.get(current)
		}
		return [...chain].toReversed().join(' → ')
	}

	function check(file: string, importer?: string) {
		const id = moduleId(file)
		if (!firstImporter.has(id)) firstImporter.set(id, importer ? moduleId(importer) : '')
		if (!isAbsolute(id)) return id
		try {
			const pkg = packageOf(dirname(id))
			if (!pkg || checkedPackages.has(pkg)) return id
			let targets: ReturnType<typeof parsePluginTargets>
			try {
				targets = parsePluginTargets((pkg.pluxel as { targets?: unknown })?.targets)
			} catch (error) {
				throw new Error(`${pkg.name ?? id}: ${(error as Error).message}`, { cause: error })
			}
			if (!isCompatibleWithTarget(targets, target))
				throw new Error(`${pkg.name ?? id} declares pluxel.targets ${JSON.stringify(targets)}`)
			checkedPackages.add(pkg)
		} catch (error) {
			throw new Error(`[pluxel:targets] ${target}: ${(error as Error).message}\n${chainTo(id)}`, {
				cause: error,
			})
		}
		return id
	}

	function installedEntry(specifier: string, importer: string, resolver: ResolverFactory) {
		if (specifier.startsWith('node:') || builtins.has(specifier) || specifier.includes(':'))
			return undefined
		return resolver.sync(dirname(importer), specifier).path
	}

	function traceExternal(file: string, importer?: string) {
		const queue = [{ file, importer }]
		for (let index = 0; index < queue.length; index++) {
			const entry = queue[index]!
			const id = check(entry.file, entry.importer)
			if (externalFiles.has(id) || !isAbsolute(id) || !runtimeCodeFile.test(id)) continue
			externalFiles.add(id)
			for (const { specifier, require } of readTargetImports(id)) {
				const resolved = installedEntry(specifier, id, require ? requireResolver : importResolver)
				if (resolved && !externalFiles.has(resolved)) queue.push({ file: resolved, importer: id })
			}
		}
	}

	return {
		name: 'pluxel:targets',
		enforce: 'pre' as const,
		buildStart() {
			firstImporter.clear()
			packages.clear()
			checkedPackages.clear()
			externalFiles.clear()
			realPaths.clear()
			importResolver = makeResolver(false)
			requireResolver = makeResolver(true)
		},
		resolveId: {
			order: 'pre' as const,
			async handler(
				this: TargetResolveContext,
				source: string,
				importer: string | undefined,
				options: object,
			) {
				if (externalize?.(source)) {
					const file = importer && installedEntry(source, importer, importResolver)
					if (file) traceExternal(file, importer)
					return { id: source, external: true }
				}
				const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
				if (!resolved) return null
				if (resolved.external) {
					const file = isAbsolute(resolved.id)
						? resolved.id
						: importer &&
							readPackageName(resolved.id) &&
							installedEntry(resolved.id, importer, importResolver)
					if (file) traceExternal(file, importer)
				} else {
					check(resolved.id, importer)
				}
				return resolved
			},
		},
	}
}
