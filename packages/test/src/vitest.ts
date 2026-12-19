import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { availableParallelism, tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { pluxelVite, type PluxelViteOptions } from '@pluxel/rolldown/vite'
import { configDefaults, mergeConfig, type ViteUserConfig } from 'vitest/config'

/**
 * Preset settings that control Pluxel's source toolchain rather than Vitest test discovery.
 *
 * They are supplied under `definePluxelVitestConfig({ pluxel: … })` and are consumed before
 * the resulting config reaches Vite/Vitest.
 */
export type PluxelVitestToolchainConfig = Pick<
	PluxelViteOptions,
	'root' | 'packageJsonPath' | 'sourceSpaces' | 'target' | 'lint' | 'database'
> &
	Readonly<{
		/**
		 * Include patterns for Pluxel semantic lowering and config extraction.
		 * Defaults to TypeScript files under `src/` and `tests/` (`.ts` and `.tsx`).
		 */
		include?: string | readonly string[]
		/** Exclude patterns for Pluxel semantic lowering and config extraction. */
		exclude?: string | readonly string[]
		/**
		 * Extra Vite plugins to run BEFORE Pluxel toolchain plugins.
		 *
		 * Useful when your test suite needs an additional transform that should apply to source
		 * before Pluxel checks authoring contracts and extracts metadata.
		 */
		prePlugins?: NonNullable<ViteUserConfig['plugins']>
	}>

/**
 * One Vitest/Vite config object with an explicit Pluxel-owned namespace.
 *
 * `test` and every other Vite field retain native Vite/Vitest semantics. `pluxel` only controls
 * the preset's source toolchain and is removed before Vite receives the resolved config.
 */
export type PluxelVitestConfig = ViteUserConfig & {
	pluxel?: PluxelVitestToolchainConfig
}

const PLUXEL_BASE_RESOLVE_CONDITIONS = ['@pluxel/hmr', 'development', '@pluxel/source'] as const

const DEFAULT_NODE_RESOLVE_CONDITIONS = [
	// Prefer Node-friendly exports in tests.
	'node',
	// Node and Vite select `import` / `require` for each resolution. Vitest also
	// forwards this list as Node --conditions, where `import` would contaminate
	// CommonJS require() calls and select their dependencies' ESM exports.
	'production',
	'default',
] as const

// Externalized dependencies are executed directly by Node. Keep bundler-only
// conditions such as `module` and `browser` out of this set: packages may map
// them to ESM that intentionally relies on extension rewriting or bundling.
const DEFAULT_NODE_EXTERNAL_RESOLVE_CONDITIONS = ['node', 'default'] as const

// `*.typecheck.*` files are compile-only API probes. They intentionally use declarations that
// are not executable Plugin source and therefore must stay out of the Vite source transforms.
// TypeScript still includes them through the package tsconfig.
const COMPILE_ONLY_TYPECHECK_EXCLUDES = [
	'**/*.typecheck.ts',
	'**/*.typecheck.tsx',
	'**/*.typecheck.mts',
	'**/*.typecheck.cts',
] as const

export interface PluxelVitestMaxWorkersOptions {
	/** Project names eligible for a higher worker cap when only those projects are selected. */
	readonly unitProjects?: readonly string[]
	/** Project names capped at 2 workers even outside CI when explicitly selected. */
	readonly integrationProjects?: readonly string[]
	/** Worker cap for unit-only project runs. Defaults to `4`. */
	readonly unitCap?: number
	/** Local fallback worker cap when project caps are configured. Defaults to `1`. */
	readonly localDefaultCap?: number
	readonly argv?: readonly string[]
}

function selectedVitestProjects(argv: readonly string[] = process.argv): string[] {
	const selected: string[] = []
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!
		if (arg === '--project' && argv[index + 1]) selected.push(argv[++index]!)
		else if (arg.startsWith('--project=')) selected.push(arg.slice('--project='.length))
	}
	return selected
}

/**
 * Resolve the shared default Vitest worker cap proportional to CPU cores under concurrent
 * workspace task execution (`vp run` runs up to 4 packages at once) while honoring
 * `PLUXEL_TEST_MAX_WORKERS`.
 */
export function resolvePluxelVitestMaxWorkers(options?: PluxelVitestMaxWorkersOptions): number {
	const explicit = Number.parseInt(process.env.PLUXEL_TEST_MAX_WORKERS ?? '', 10)
	if (Number.isInteger(explicit) && explicit > 0) return explicit
	const cores = availableParallelism()
	if (options?.unitProjects || options?.integrationProjects) {
		const selected = selectedVitestProjects(options.argv)
		if (
			options.unitProjects &&
			selected.length > 0 &&
			selected.every((name) => options.unitProjects!.includes(name))
		) {
			return Math.max(1, Math.min(options.unitCap ?? 4, cores))
		}
		if (
			process.env.CI ||
			(options.integrationProjects &&
				selected.length > 0 &&
				selected.every((name) => options.integrationProjects!.includes(name)))
		) {
			return Math.max(1, Math.min(2, cores))
		}
		return Math.max(1, Math.min(options.localDefaultCap ?? 1, cores))
	}
	if (process.env.CI) return Math.max(1, Math.min(2, cores))
	return Math.max(1, Math.min(3, Math.ceil(cores / 4)))
}

function buildPluxelResolveConditions(env = process.env.NODE_ENV): string[] {
	const extras = env ? [env] : []
	return uniqStrings([
		...PLUXEL_BASE_RESOLVE_CONDITIONS,
		...DEFAULT_NODE_RESOLVE_CONDITIONS,
		...extras,
	])
}

function toArray(value: string | readonly string[] | undefined): string[] | undefined {
	if (value === undefined) return undefined
	return typeof value === 'string' ? [value] : [...value]
}

function asPluginArray(value: ViteUserConfig['plugins']): NonNullable<ViteUserConfig['plugins']> {
	if (!value) return []
	return Array.isArray(value) ? value : [value]
}

function uniqStrings(values: string[]): string[] {
	return Array.from(new Set(values))
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index])
}

function assertCompatibleConditions(
	field: string,
	provided: readonly string[] | undefined,
	expected: readonly string[],
): void {
	if (provided === undefined) return
	if (Array.isArray(provided) && sameStringArray(provided, expected)) return
	throw new TypeError(
		`[pluxel/test/vitest] Conflicting ${field}: ${JSON.stringify(provided)}. Pluxel owns test module resolution conditions (${JSON.stringify(expected)}) and does not allow overriding them.`,
	)
}

function normalizeGlob(pattern: string): string {
	if (pattern.startsWith('**/') || pattern.startsWith('/') || pattern.startsWith('!'))
		return pattern
	return `**/${pattern}`
}

function normalizeGlobs(patterns: string[]): string[] {
	return uniqStrings(
		patterns.flatMap((pattern) => {
			const normalized = normalizeGlob(pattern)
			// Vite's hook-filter glob matcher treats the final `**/` as one-or-more
			// directories. Add the zero-depth form so `src/index.ts` is transformed too.
			const direct = normalized.replace(/\/\*\*\/([^/]+)$/, '/$1')
			return direct === normalized ? [normalized] : [normalized, direct]
		}),
	)
}

/**
 * Opinionated Vitest preset for Pluxel tests:
 * - resolves plugin, neutral-development, then framework-source entries in that order
 * - installs the source compiler and database metadata extraction
 */
export function definePluxelVitestConfig(config: PluxelVitestConfig = {}): ViteUserConfig {
	const { pluxel: toolchain = {}, ...overrides } = config
	const include = normalizeGlobs(
		toArray(toolchain.include) ?? [
			'src/**/*.ts',
			'src/**/*.tsx',
			'tests/**/*.ts',
			'tests/**/*.tsx',
		],
	)
	const exclude = normalizeGlobs([
		...(toArray(toolchain.exclude) ?? ['**/node_modules/**', '**/.pluxel/**', '**/*.d.ts']),
		...COMPILE_ONLY_TYPECHECK_EXCLUDES,
	])
	const baseConditions = buildPluxelResolveConditions()
	assertCompatibleConditions('resolve.conditions', overrides.resolve?.conditions, baseConditions)
	assertCompatibleConditions(
		'resolve.externalConditions',
		overrides.resolve?.externalConditions,
		DEFAULT_NODE_EXTERNAL_RESOLVE_CONDITIONS,
	)
	assertCompatibleConditions(
		'ssr.resolve.conditions',
		overrides.ssr?.resolve?.conditions,
		baseConditions,
	)
	assertCompatibleConditions(
		'ssr.resolve.externalConditions',
		overrides.ssr?.resolve?.externalConditions,
		DEFAULT_NODE_EXTERNAL_RESOLVE_CONDITIONS,
	)
	const cacheRoot = resolve(overrides.root ?? toolchain.root ?? process.cwd())
	const defaultCacheDir = resolve(
		tmpdir(),
		'pluxel-vitest-cache',
		createHash('sha256').update(cacheRoot).digest('hex').slice(0, 12),
	)
	// Source metadata and service classes must run in the same loader. A packed
	// plugin imports published Services with Node, so Vitest must externalize it too.
	const services = createRequire(import.meta.url)('@pluxel/services/package.json')
	const testEntry = services.exports['./internal/test']
	const inlineServices =
		typeof testEntry === 'object' && Object.hasOwn(testEntry, '@pluxel/source')
			? ['@pluxel/services']
			: []

	const base: ViteUserConfig = {
		...(overrides.cacheDir === undefined ? { cacheDir: defaultCacheDir } : {}),
		ssr: {
			noExternal: inlineServices,
		},
		test: {
			environment: 'node',
			exclude: [...configDefaults.exclude, '**/.pluxel/**'],
			maxWorkers: resolvePluxelVitestMaxWorkers(),
			testTimeout: 15_000,
			// Monorepos commonly have packages without tests. Keep local runs friendly,
			// but still allow CI to fail if a project unexpectedly has no tests.
			passWithNoTests: !process.env.CI,
			server: {
				deps: { inline: inlineServices },
			},
		},
	}

	const overridePlugins = asPluginArray(overrides.plugins)
	const { plugins: _ignored, ...rest } = overrides
	const merged = mergeConfig(base, rest as ViteUserConfig) as ViteUserConfig
	const toolchainPlugins: NonNullable<ViteUserConfig['plugins']> = [
		...asPluginArray(toolchain.prePlugins),
		pluxelVite({
			root: toolchain.root,
			packageJsonPath: toolchain.packageJsonPath,
			sourceSpaces: toolchain.sourceSpaces,
			target: toolchain.target,
			include,
			exclude,
			database: toolchain.database ?? true,
			lint: toolchain.lint,
		}),
	]

	// Keep Pluxel resolution deterministic: internal packages use @pluxel/source,
	// plugin packages use @pluxel/hmr. Do not let per-package config widen this.
	merged.resolve = {
		...merged.resolve,
		conditions: baseConditions,
		externalConditions: [...DEFAULT_NODE_EXTERNAL_RESOLVE_CONDITIONS],
	}
	merged.ssr = merged.ssr ?? {}
	merged.ssr.resolve = {
		...merged.ssr.resolve,
		conditions: baseConditions,
		externalConditions: [...DEFAULT_NODE_EXTERNAL_RESOLVE_CONDITIONS],
	}

	// Compose plugins with explicit order control.
	merged.plugins = [...toolchainPlugins, ...overridePlugins]

	return merged
}

const defaultPluxelVitestConfig: ViteUserConfig = definePluxelVitestConfig()

export default defaultPluxelVitestConfig
