import { existsSync, statSync } from 'node:fs'
import { glob, readFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import type { UserConfig as VitePlusConfig } from 'vite-plus'
import type { OxlintConfig } from 'vite-plus/lint'
import type { WorkspaceInfo } from './info'

type ViteTask = Exclude<
	NonNullable<NonNullable<VitePlusConfig['run']>['tasks']>[string],
	string | string[]
>
type ViteTaskCache = Exclude<ViteTask['cache'], boolean | undefined>

export const PLUXEL_TASK_UNTRACKED_ENV = [
	'CHOKIDAR_INTERVAL',
	'CHOKIDAR_USEPOLLING',
	'PLUXEL_TEST_MAX_WORKERS',
	'PNPM_CONFIG_PM_ON_FAIL',
	'PNPM_CONFIG_WORKSPACE_DIR',
] as const

export const PLUXEL_DEPENDENCY_BUILDS: NonNullable<ViteTask['dependsOn']> = [
	{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] },
]

/** Shared Oxlint baseline for Pluxel workspaces and standalone plugin packages. */
export function definePluxelOxlintConfig(overrides: Partial<OxlintConfig> = {}): OxlintConfig {
	const baseIgnorePatterns = [
		'**/dist/**',
		'**/*.typecheck.{ts,tsx,mts,cts}',
		'.ci/pluxel/**',
		'.pnpmfile.cjs',
		'pluxel.pnpmfile.cjs',
	]
	const baseRules: NonNullable<OxlintConfig['rules']> = {
		'eslint/no-unused-vars': 'warn',
		'import/no-unassigned-import': 'off',
		'react/exhaustive-deps': 'error',
		'react/react-in-jsx-scope': 'off',
		'react/rules-of-hooks': 'error',
	}
	return {
		...overrides,
		env: { builtin: true, ...overrides.env },
		options: { typeAware: true, typeCheck: true, ...overrides.options },
		plugins: overrides.plugins ?? ['typescript', 'unicorn', 'import', 'promise', 'react', 'vitest'],
		categories: {
			correctness: 'error',
			suspicious: 'error',
			perf: 'error',
			...overrides.categories,
		},
		ignorePatterns: [...baseIgnorePatterns, ...(overrides.ignorePatterns ?? [])],
		rules: {
			...baseRules,
			...overrides.rules,
		},
	} satisfies OxlintConfig
}

/** Shared Vite+ task cache inputs for workspace and standalone plugin packages. */
export function pluxelTaskCache(
	overrides: Partial<ViteTaskCache> = {},
	options: { workspaceBase?: boolean } = {},
): ViteTaskCache {
	const workspaceBase = options.workspaceBase ?? true
	const outputInputs: NonNullable<ViteTaskCache['input']> = []
	if (!overrides.input) {
		for (const rule of overrides.output ?? []) {
			if (typeof rule === 'string') {
				if (!rule.startsWith('!')) outputInputs.push(`!${rule}`)
			} else if ('pattern' in rule && !rule.pattern.startsWith('!')) {
				outputInputs.push({
					...rule,
					pattern: `!${rule.pattern}`,
				})
			}
		}
	}
	const baseInputs: NonNullable<ViteTaskCache['input']> = workspaceBase
		? [
				{ auto: true },
				...outputInputs,
				{ pattern: '.gitignore', base: 'workspace' },
				'**/.gitignore',
				{ pattern: 'tsconfig*.json', base: 'workspace' },
				{ pattern: 'mise.toml', base: 'workspace' },
				{ pattern: '.ci/pluxel/pnpm-lock.yaml', base: 'workspace' },
				{ pattern: '!**/node_modules/.vite/**', base: 'workspace' },
				{ pattern: '!**/node_modules/.vitest-cache/**', base: 'workspace' },
				{ pattern: '!**/.pluxel/plugin-artifacts/**', base: 'workspace' },
				{ pattern: '!**/.pluxel/workbench-generated/**', base: 'workspace' },
				{ pattern: '!**/.pluxel/vite-workbench-ui-cache/**', base: 'workspace' },
				{ pattern: '!**/tsconfig.tsbuildinfo', base: 'workspace' },
			]
		: [
				{ auto: true },
				...outputInputs,
				'**/.gitignore',
				'tsconfig*.json',
				'mise.toml',
				'.ci/pluxel/pnpm-lock.yaml',
				'!**/node_modules/.vite/**',
				'!**/node_modules/.vitest-cache/**',
				'!**/.pluxel/plugin-artifacts/**',
				'!**/.pluxel/workbench-generated/**',
				'!**/.pluxel/vite-workbench-ui-cache/**',
				'!**/tsconfig.tsbuildinfo',
			]
	return {
		...overrides,
		input: [...baseInputs, ...(overrides.input ?? [])],
		env: [
			...new Set([
				'CI',
				'NODE_ENV',
				'PLUXEL_SOURCE_MODE',
				'PLUXEL_DISABLE_ARTIFACT_CACHE',
				...(overrides.env ?? []),
			]),
		],
		untrackedEnv: [...new Set([...PLUXEL_TASK_UNTRACKED_ENV, ...(overrides.untrackedEnv ?? [])])],
		output: overrides.output ?? [],
	}
}

/** Cached Paraglide i18n preparation task (`pluxel i18n`) for packages with `project.inlang`. */
export function pluxelI18nTask(options: { workspaceBase?: boolean } = {}): ViteTask {
	return {
		command: 'pluxel i18n',
		cache: pluxelTaskCache({ output: ['.pluxel/i18n/**'] }, options),
	}
}

export type PluxelPluginTaskOptions = Readonly<{
	/** Command for `compile`. @defaultValue 'pluxel build' */
	buildCommand?: string
	/** Generate and cache `.pluxel/i18n/**` via `prepare-i18n` before build/test/typecheck. */
	i18n?: boolean
	/** Additional tasks that must finish before `check-tests` runs. */
	testPrerequisites?: readonly string[]
	/**
	 * Whether `check-tests` must build this package before running Vitest.
	 * Defaults to `false` because Pluxel tests run directly against source via `@pluxel/hmr` / `@pluxel/source`.
	 */
	testDependsOnSelfCompile?: boolean
	/** Output globs cached by `compile`. @defaultValue ['dist/**', 'web/dist/**'] */
	buildOutput?: NonNullable<ViteTaskCache['output']>
}>

function buildWorkspaceMemberTasks(
	options: PluxelPluginTaskOptions = {},
): Record<string, ViteTask> {
	const buildOutput = options.buildOutput ?? ['dist/**', 'web/dist/**']
	const i18nDeps: NonNullable<ViteTask['dependsOn']> = options.i18n ? ['prepare-i18n'] : []
	const baseDeps: NonNullable<ViteTask['dependsOn']> = [...i18nDeps, ...PLUXEL_DEPENDENCY_BUILDS]
	const testDeps: NonNullable<ViteTask['dependsOn']> = [
		...baseDeps,
		...(options.testDependsOnSelfCompile ? ['compile'] : []),
		...(options.testPrerequisites ?? []),
	]
	const testCacheExcludes = options.testDependsOnSelfCompile
		? []
		: buildOutput
				.filter((rule): rule is string => typeof rule === 'string' && !rule.startsWith('!'))
				.map((rule) => `!${rule}`)
	return {
		...(options.i18n ? { 'prepare-i18n': pluxelI18nTask() } : {}),
		compile: {
			command: options.buildCommand ?? 'pluxel build',
			dependsOn: baseDeps,
			cache: pluxelTaskCache({ output: buildOutput }),
		},
		'check-tests': {
			command: 'vp test run',
			dependsOn: testDeps,
			cache: pluxelTaskCache(testCacheExcludes.length > 0 ? { input: testCacheExcludes } : {}),
		},
		'check-types': {
			command: 'tsc --noEmit --pretty false',
			dependsOn: baseDeps,
			cache: pluxelTaskCache(),
		},
	}
}

/**
 * Native Vite+ config with an explicit Pluxel-owned namespace for workspace plugin members.
 *
 * Every top-level field (`pack`, `run`, `test`, `plugins`, …) retains native Vite+ semantics.
 * Custom `run.tasks` entries merge on top of the standard Pluxel plugin tasks.
 */
export type PluxelPluginConfig = VitePlusConfig & {
	pluxel?: PluxelPluginTaskOptions
}

/** Standard Vite+ configuration for a workspace plugin member (`plugins/*`). */
export function definePluxelPluginConfig(config: PluxelPluginConfig = {}): VitePlusConfig {
	const { pluxel = {}, run, ...overrides } = config
	return {
		...overrides,
		run: {
			...run,
			tasks: {
				...buildWorkspaceMemberTasks(pluxel),
				...run?.tasks,
			},
		},
	}
}

export type PluxelPackageTaskOptions = Omit<PluxelPluginTaskOptions, 'buildCommand'>

/**
 * Native Vite+ config with an explicit Pluxel-owned namespace for workspace library packages (`packages/*`).
 *
 * Uses `vp pack` for `compile` and caches `dist/**` by default while preserving native `pack`,
 * `test`, and custom `run.tasks` overrides.
 */
export type PluxelPackageConfig = VitePlusConfig & {
	pluxel?: PluxelPackageTaskOptions
}

/** Standard Vite+ configuration for a workspace library package (`packages/*`). */
export function definePluxelPackageConfig(config: PluxelPackageConfig = {}): VitePlusConfig {
	const { pluxel = {}, run, ...overrides } = config
	return {
		...overrides,
		run: {
			...run,
			tasks: {
				...buildWorkspaceMemberTasks({
					buildOutput: ['dist/**'],
					...pluxel,
					buildCommand: 'vp pack',
				}),
				...run?.tasks,
			},
		},
	}
}

/**
 * Pluxel-owned task-graph options for application monorepo root `vite.config.ts`.
 *
 * Supplied under `definePluxelWorkspaceConfig({ pluxel: … })` and removed before Vite+
 * receives the resolved config.
 */
export type PluxelWorkspaceToolchainOptions = Readonly<{
	/** Workspace root directory (typically `import.meta.dirname`). */
	root: string
	/**
	 * Primary host package name (for example `'@example/host'`).
	 * Built by `workspace:build` and excluded from `verify:prep` so type-aware lint runs
	 * in parallel with the full host bundle.
	 */
	host: string
	/**
	 * Additional `<pkg>#compile` tasks required by `workspace:build` beyond `<host>#compile`.
	 */
	extraBuildTasks?: readonly string[]
	/**
	 * Additional package names excluded from `verify:prep` beyond `host`.
	 */
	excludeFromPrep?: readonly string[]
}>

/**
 * Native Vite+ root config with an explicit Pluxel-owned namespace for application monorepos.
 *
 * Every top-level field (`fmt`, `lint`, `run`, `staged`, …) retains native Vite+ semantics.
 * Custom `run.tasks` entries merge on top of the standard single-pass workspace task graph.
 */
export type PluxelWorkspaceConfig = VitePlusConfig & {
	pluxel: PluxelWorkspaceToolchainOptions
}

/**
 * Standard root Vite+ configuration for a Pluxel application monorepo.
 *
 * Uses Plan B single-pass parallel verification:
 * - `verify:prep` compiles non-host workspace packages/plugins (each plugin `compile` runs
 *   `lintPluginPackage` under cache) and generates i18n artifacts;
 * - `verify:checks` lints application packages and runs `vp fmt --check && vp lint --type-aware --type-check`
 *   in parallel with `<host>#compile`;
 * - `workspace:test` runs every member's `check-tests` directly against source without waiting on self `compile`.
 */
export async function definePluxelWorkspaceConfig(
	config: PluxelWorkspaceConfig,
): Promise<VitePlusConfig> {
	const { pluxel, lint, run, ...overrides } = config
	const root = pluxel?.root?.trim()
	const host = pluxel?.host?.trim()
	if (!root) throw new TypeError('[pluxel:workspace] `pluxel.root` must be a non-empty path')
	if (!host)
		throw new TypeError('[pluxel:workspace] `pluxel.host` must be a non-empty package name')

	const prepExcluded = [host, ...(pluxel.excludeFromPrep ?? [])]
	const [i18nTasks, prepCompileTasks, testTasks] = await Promise.all([
		workspaceI18nTasks(root),
		workspaceCompileTasks(root, { exclude: prepExcluded }),
		workspaceTestTasks(root),
	])
	const hasGovernanceScript = existsSync(join(root, 'scripts', 'check-workspace-governance.mjs'))
	const governanceCommand = hasGovernanceScript
		? 'pluxel workspace doctor && node scripts/check-workspace-governance.mjs'
		: 'pluxel workspace doctor'
	const fixCommand = hasGovernanceScript
		? 'pluxel lint --workspace --fix && vp check --fix && node scripts/check-workspace-governance.mjs'
		: 'pluxel lint --workspace --fix && vp check --fix'

	const lintConfig = lint ?? definePluxelOxlintConfig()
	const defaultTasks: NonNullable<NonNullable<VitePlusConfig['run']>['tasks']> = {
		'governance:check': {
			command: governanceCommand,
			cache: false,
		},
		'verify:lint-applications': {
			command: 'pluxel lint --workspace --scope applications',
			cache: false,
		},
		'verify:prep': {
			command: [],
			dependsOn: [...i18nTasks, ...prepCompileTasks],
		},
		'verify:checks': {
			// Plugin packages already ran `lintPluginPackage` inside cached `compile`; only lint applications here.
			command: 'vp fmt --check && vp lint --type-aware --type-check',
			dependsOn: ['verify:prep', 'verify:lint-applications'],
			cache: false,
		},
		'check-workspace': {
			command: 'vp fmt --check && vp lint --type-aware --type-check',
			dependsOn: ['governance:check', 'verify:prep', 'verify:lint-applications'],
			cache: false,
		},
		'fix-workspace': {
			command: fixCommand,
			...(i18nTasks.length > 0 ? { dependsOn: i18nTasks } : {}),
			cache: false,
		},
		'workspace:build': {
			command: [],
			dependsOn: [`${host}#compile`, ...(pluxel.extraBuildTasks ?? [])],
		},
		'workspace:test': {
			command: [],
			dependsOn: testTasks,
		},
		'workspace:verify': {
			command: [],
			cache: false,
			dependsOn: ['governance:check', 'verify:checks', 'workspace:build', 'workspace:test'],
		},
	}

	return {
		...overrides,
		lint: {
			...lintConfig,
			options: { typeAware: true, typeCheck: true, ...lintConfig.options },
		},
		run: {
			...run,
			cache: run?.cache ?? { scripts: false, tasks: true },
			tasks: {
				...defaultTasks,
				...run?.tasks,
			},
		},
	}
}

/**
 * Pluxel-owned task-graph knobs for standalone publishable plugin repositories.
 *
 * Supplied under `definePluxelStandalonePluginConfig({ pluxel: … })` and removed
 * before Vite+ receives the resolved config.
 */
export type PluxelStandalonePluginToolchainOptions = Readonly<{
	/** Generate and cache `.pluxel/i18n/**` via `prepare-i18n` before build/test/typecheck. */
	i18n?: boolean
	/** Set true only if this package's tests consume compiled `dist/` outputs instead of source. */
	testDependsOnSelfCompile?: boolean
}>

/**
 * Native Vite+ root config with an explicit Pluxel-owned namespace for standalone plugin repositories.
 *
 * Every top-level field (`fmt`, `lint`, `pack`, `run`, `plugins`, `test`, `staged`, …) retains
 * native Vite+ semantics. Custom `run.tasks` entries merge on top of the Pluxel baseline tasks.
 */
export type PluxelStandalonePluginConfig = VitePlusConfig & {
	pluxel?: PluxelStandalonePluginToolchainOptions
}

/**
 * Standard root Vite+ configuration for a standalone publishable plugin repository.
 *
 * Uses Plan B single-pass verification: `compile` runs `lintPluginPackage`, `verify:checks`
 * runs `vp fmt --check && vp lint --type-aware --type-check` after `compile` (without re-running
 * `pluxel lint`), and `check-tests` runs directly against source without waiting on `compile`.
 */
export function definePluxelStandalonePluginConfig(
	config: PluxelStandalonePluginConfig = {},
): VitePlusConfig {
	const { pluxel = {}, lint, run, ...overrides } = config
	const lintConfig = lint ?? definePluxelOxlintConfig()
	const i18nDeps = pluxel.i18n ? ['prepare-i18n'] : []
	const testDeps = [...i18nDeps, ...(pluxel.testDependsOnSelfCompile ? ['compile'] : [])]
	const defaultTasks: NonNullable<NonNullable<VitePlusConfig['run']>['tasks']> = {
		...(pluxel.i18n ? { 'prepare-i18n': pluxelI18nTask({ workspaceBase: false }) } : {}),
		compile: {
			command: 'pluxel build',
			...(i18nDeps.length > 0 ? { dependsOn: i18nDeps } : {}),
			cache: pluxelTaskCache({ output: ['dist/**'] }, { workspaceBase: false }),
		},
		'check-tests': {
			command: 'vp test run',
			...(testDeps.length > 0 ? { dependsOn: testDeps } : {}),
			cache: pluxelTaskCache({}, { workspaceBase: false }),
		},
		'check-types': {
			command: 'tsc --noEmit --pretty false',
			...(i18nDeps.length > 0 ? { dependsOn: i18nDeps } : {}),
			cache: pluxelTaskCache({}, { workspaceBase: false }),
		},
		// `compile` already runs `lintPluginPackage` and emits `dist/control/index.d.mts`.
		'verify:checks': {
			command: 'vp fmt --check && vp lint --type-aware --type-check',
			dependsOn: ['compile', ...i18nDeps],
			cache: false,
		},
		'governance:check': { command: 'pluxel workspace doctor', cache: false },
		'workspace:verify': {
			command: [],
			cache: false,
			dependsOn: ['governance:check', 'verify:checks', 'check-tests', 'compile'],
		},
	}
	return {
		...overrides,
		lint: {
			...lintConfig,
			options: { typeAware: true, typeCheck: true, ...lintConfig.options },
		},
		run: {
			...run,
			cache: run?.cache ?? { scripts: false, tasks: true },
			tasks: {
				...defaultTasks,
				...run?.tasks,
			},
		},
	}
}

async function workspaceMembers(workspace: WorkspaceInfo) {
	const { readRawManifest } = await import('./manifest')
	return workspace.packageDirs
		.filter((dir) => dir !== workspace.root)
		.map((dir) => ({ dir, manifest: readRawManifest(join(dir, 'package.json')).data }))
}

/** Select test scripts from pnpm members, preserving package-specific commands and hooks. */
export async function workspaceTestTasks(root: string): Promise<string[]> {
	const { loadWorkspaceInfo } = await import('./info')
	const tasks: string[] = []
	for (const { dir, manifest } of await workspaceMembers(await loadWorkspaceInfo(root))) {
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

/** Select `prepare-i18n` tasks for every workspace member declaring `project.inlang/settings.json`. */
export async function workspaceI18nTasks(root: string): Promise<string[]> {
	const { loadWorkspaceInfo } = await import('./info')
	const tasks: string[] = []
	for (const { dir, manifest } of await workspaceMembers(await loadWorkspaceInfo(root))) {
		if (!existsSync(join(dir, 'project.inlang', 'settings.json'))) continue
		if (!manifest.name) {
			throw new Error(`Missing package name for i18n project in ${dir}/package.json`)
		}
		tasks.push(`${manifest.name}#prepare-i18n`)
	}
	return tasks
}

/** Select `compile` tasks for workspace members with a `build` script (e.g. non-host packages for `verify:prep`). */
export async function workspaceCompileTasks(
	root: string,
	options: { exclude?: readonly string[] } = {},
): Promise<string[]> {
	const { loadWorkspaceInfo } = await import('./info')
	const excluded = new Set(options.exclude)
	const tasks: string[] = []
	for (const { dir, manifest } of await workspaceMembers(await loadWorkspaceInfo(root))) {
		const { name, scripts } = manifest
		if (!scripts?.build) continue
		if (!name) throw new Error(`Missing package name for build script in ${dir}/package.json`)
		if (excluded.has(name)) continue
		tasks.push(`${name}#compile`)
	}
	return tasks
}

/** Verify the starter's catalogs, layout and library boundaries and return the number of package roots checked. */
export async function checkStarterWorkspace(
	root: string,
	additionalPatterns: readonly string[] = [],
): Promise<number> {
	const [{ loadWorkspaceInfo }, { parse }] = await Promise.all([import('./info'), import('yaml')])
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
	const packages = [
		{ dir: root, manifest: workspace.manifest },
		...(await workspaceMembers(workspace)),
	]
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
	const [{ parseSync }, { declaresConcretePlugin }] = await Promise.all([
		import('oxc-parser'),
		import('../compiler/plugin-ast'),
	])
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
