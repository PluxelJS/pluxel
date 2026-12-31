import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import {
	isCompatibleWithHostTarget,
	parsePluginTargets,
	type HostTarget,
} from '@pluxel/core/plugin-targets'
import { ResolverFactory } from 'oxc-resolver'
import { builtins, readPackageName } from '../artifacts/node-module-imports'
import type { WorkspacePackageJson } from '../workspace/package-json'
import { readTargetImports, runtimeCodeFile, targetConditions } from './analysis'

type TargetResolveContext = {
	addWatchFile(file: string): void
	resolve(
		source: string,
		importer: string | undefined,
		options: { skipSelf: boolean },
	): Promise<{ id: string; external: boolean | 'absolute' } | null>
}

/** Check the selected Host target against resolved imports, including external dependencies. */
export function targetResolvePlugin(
	target: HostTarget,
	externalize?: (specifier: string) => boolean,
): {
	name: string
	enforce: 'pre'
	buildStart: () => void
	watchChange(file: string): void
	resolveId: {
		order: 'pre'
		handler(
			this: TargetResolveContext,
			source: string,
			importer: string | undefined,
			options: object,
		): Promise<{ id: string; external: boolean | 'absolute' } | null>
	}
} {
	const firstImporter = new Map<string, string>()
	const packages = new Map<string, WorkspacePackageJson | undefined>()
	const checkedPackages = new Set<WorkspacePackageJson>()
	const externalFiles = new Set<string>()
	const realPaths = new Map<string, string>()
	let importResolver: ResolverFactory
	let requireResolver: ResolverFactory

	function makeResolver(require: boolean) {
		const conditions = targetConditions(target, require)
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

	function packageOf(dir: string, watch: (file: string) => void): WorkspacePackageJson | undefined {
		if (packages.has(dir)) return packages.get(dir)
		const file = join(dir, 'package.json')
		let manifest: WorkspacePackageJson | undefined
		try {
			const raw = readFileSync(file, 'utf8')
			watch(file)
			manifest = JSON.parse(raw)
		} catch (error) {
			if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
				throw new Error(`Cannot read ${file}`, { cause: error })
			const parent = dirname(dir)
			if (parent !== dir) manifest = packageOf(parent, watch)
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

	function check(file: string, importer: string | undefined, watch: (file: string) => void) {
		const id = moduleId(file)
		if (!firstImporter.has(id)) firstImporter.set(id, importer ? moduleId(importer) : '')
		if (!isAbsolute(id)) return id
		try {
			const pkg = packageOf(dirname(id), watch)
			if (!pkg || checkedPackages.has(pkg)) return id
			let targets: ReturnType<typeof parsePluginTargets>
			try {
				targets = parsePluginTargets((pkg.pluxel as { targets?: unknown })?.targets)
			} catch (error) {
				throw new Error(`${pkg.name ?? id}: ${(error as Error).message}`, { cause: error })
			}
			if (!isCompatibleWithHostTarget(targets, target))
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

	function traceExternal(
		file: string,
		importer: string | undefined,
		watch: (file: string) => void,
	) {
		const queue = [{ file, importer }]
		const inspected = new Set<string>()
		for (let index = 0; index < queue.length; index++) {
			const entry = queue[index]!
			const id = check(entry.file, entry.importer, watch)
			if (
				externalFiles.has(id) ||
				inspected.has(id) ||
				!isAbsolute(id) ||
				!runtimeCodeFile.test(id)
			)
				continue
			inspected.add(id)
			watch(id)
			for (const { specifier, require, reachableTargets } of readTargetImports(id)) {
				if (reachableTargets && !reachableTargets.has(target)) continue
				const resolved = installedEntry(specifier, id, require ? requireResolver : importResolver)
				if (resolved && !externalFiles.has(resolved)) queue.push({ file: resolved, importer: id })
			}
		}
		// A rejected graph must be inspected again on a retry.
		for (const id of inspected) externalFiles.add(id)
	}

	function reset(): void {
		firstImporter.clear()
		packages.clear()
		checkedPackages.clear()
		externalFiles.clear()
		realPaths.clear()
		importResolver = makeResolver(false)
		requireResolver = makeResolver(true)
	}

	return {
		name: 'pluxel:targets',
		enforce: 'pre' as const,
		buildStart: reset,
		watchChange(file: string) {
			if (basename(file) === 'package.json' || externalFiles.has(realPaths.get(file) ?? file)) {
				reset()
			}
		},
		resolveId: {
			order: 'pre' as const,
			async handler(
				this: TargetResolveContext,
				source: string,
				importer: string | undefined,
				options: object,
			) {
				const watch = (file: string) => this.addWatchFile(file)
				if (externalize?.(source)) {
					const file = importer && installedEntry(source, importer, importResolver)
					if (file) traceExternal(file, importer, watch)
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
					if (file) traceExternal(file, importer, watch)
				} else {
					check(resolved.id, importer, watch)
				}
				return resolved
			},
		},
	}
}
