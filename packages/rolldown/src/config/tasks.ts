import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { loadWorkspaceRuntime } from './runtime'
import {
	collectOutputExclusions,
	pluxelTaskCache,
	type ViteTask,
	type ViteTaskCache,
} from './task-cache'

const DEPENDENCY_BUILDS: NonNullable<ViteTask['dependsOn']> = [
	{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] },
]
const DEFAULT_TYPECHECK_COMMAND = 'tsrs --noEmit --pretty false'

function i18nTask(options: { workspaceBase?: boolean } = {}): ViteTask {
	return {
		command: 'pluxel i18n',
		cache: pluxelTaskCache({ output: ['.pluxel/i18n/**'] }, options),
	}
}

export type PluxelMemberTasksOptions = Readonly<{
	/** Command for `compile`. @defaultValue 'vp pack' */
	buildCommand?: string
	/** Output globs cached by `compile`. @defaultValue ['dist/**'] */
	buildOutput?: NonNullable<ViteTaskCache['output']>
	/** Generate and cache `.pluxel/i18n/**` via `prepare-i18n` before build/test/typecheck. */
	i18n?: boolean
	/** Command for `check-tests`. @defaultValue 'vp test run' */
	testCommand?: string
	/** Additional tasks that must finish before `check-tests` runs. */
	testPrerequisites?: readonly string[]
	/**
	 * Whether `check-tests` must build this package before running Vitest.
	 * Defaults to `false` because Pluxel tests run directly against source via `@pluxel/hmr` / `@pluxel/source`.
	 */
	testDependsOnSelfCompile?: boolean
	/** Override cache configuration for `check-tests`, or set `false` to disable caching. */
	testCache?: false | Partial<ViteTaskCache>
	/** Command for `check-types`. @defaultValue 'tsrs --noEmit --pretty false' */
	typecheckCommand?: string
	/** Additional tasks that must finish before `check-types` runs. */
	typecheckDependsOn?: NonNullable<ViteTask['dependsOn']>
}>

/** Standard Vite+ tasks for a workspace library or plugin member (`packages/*`, `plugins/*`). */
export function pluxelMemberTasks(
	options: PluxelMemberTasksOptions = {},
): Record<string, ViteTask> {
	const buildOutput = options.buildOutput ?? ['dist/**']
	const i18nDeps: NonNullable<ViteTask['dependsOn']> = options.i18n ? ['prepare-i18n'] : []
	const baseDeps: NonNullable<ViteTask['dependsOn']> = [...i18nDeps, ...DEPENDENCY_BUILDS]
	const testDeps: NonNullable<ViteTask['dependsOn']> = [
		...baseDeps,
		...(options.testDependsOnSelfCompile ? ['compile'] : []),
		...(options.testPrerequisites ?? []),
	]
	const buildOutputExclusions = collectOutputExclusions(buildOutput)
	const testExclusions = options.testDependsOnSelfCompile ? [] : buildOutputExclusions

	const testCache: ViteTask['cache'] =
		options.testCache === false
			? false
			: pluxelTaskCache({
					...options.testCache,
					input: [...testExclusions, ...(options.testCache?.input ?? [])],
				})

	return {
		...(options.i18n ? { 'prepare-i18n': i18nTask() } : {}),
		compile: {
			command: options.buildCommand ?? 'vp pack',
			dependsOn: baseDeps,
			cache: pluxelTaskCache({ output: buildOutput }),
		},
		'check-tests': {
			command: options.testCommand ?? 'vp test run',
			dependsOn: testDeps,
			cache: testCache,
		},
		'check-types': {
			command: options.typecheckCommand ?? DEFAULT_TYPECHECK_COMMAND,
			dependsOn: [...baseDeps, ...(options.typecheckDependsOn ?? [])],
			cache: pluxelTaskCache(
				buildOutputExclusions.length > 0 ? { input: buildOutputExclusions } : {},
			),
		},
	}
}

export type PluxelHostWebTaskOptions = Readonly<{
	/** Command for `compile-web`. @defaultValue 'vp build --config vite.config.ts' */
	command?: string
	/** Output globs cached by `compile-web`. @defaultValue ['web/dist/**'] */
	output?: NonNullable<ViteTaskCache['output']>
	/** Additional tasks that must finish before `compile-web` runs. */
	dependsOn?: NonNullable<ViteTask['dependsOn']>
}>

export type PluxelHostTasksOptions = Readonly<{
	/**
	 * Build a co-located web client (`compile-web`) before `compile` packs the Host.
	 * Pass `true` for the standard `vp build --config vite.config.ts` -> `web/dist/**` task,
	 * or pass an options object to customize command, outputs, or extra dependencies.
	 */
	web?: boolean | PluxelHostWebTaskOptions
	/** Generate and cache `.pluxel/i18n/**` via `prepare-i18n` before build/typecheck. */
	i18n?: boolean
	/** Command for `compile`. @defaultValue 'vp pack' */
	buildCommand?: string
	/** Output globs cached by `compile`. @defaultValue ['dist/**'] */
	buildOutput?: NonNullable<ViteTaskCache['output']>
	/** Additional tasks that must finish before `compile` runs. */
	compileDependsOn?: NonNullable<ViteTask['dependsOn']>
	/** Additional tasks that must finish before `check-types` runs. */
	typecheckDependsOn?: NonNullable<ViteTask['dependsOn']>
}>

/** Standard Vite+ tasks for a Pluxel Host package (`host/vite.config.ts`). */
export function pluxelHostTasks(options: PluxelHostTasksOptions = {}): Record<string, ViteTask> {
	const buildOutput = options.buildOutput ?? ['dist/**']
	const i18nDeps: NonNullable<ViteTask['dependsOn']> = options.i18n ? ['prepare-i18n'] : []
	const baseDeps: NonNullable<ViteTask['dependsOn']> = [...i18nDeps, ...DEPENDENCY_BUILDS]

	const webOptions: PluxelHostWebTaskOptions | undefined =
		options.web === true ? {} : options.web || undefined
	const webOutput = webOptions?.output ?? ['web/dist/**']
	const typecheckExclusions = collectOutputExclusions([
		...buildOutput,
		...(webOptions ? webOutput : []),
	])

	return {
		...(options.i18n ? { 'prepare-i18n': i18nTask() } : {}),
		...(webOptions
			? {
					'compile-web': {
						command: webOptions.command ?? 'vp build --config vite.config.ts',
						dependsOn: [...baseDeps, ...(webOptions.dependsOn ?? [])],
						cache: pluxelTaskCache({ output: webOutput }),
					},
				}
			: {}),
		compile: {
			command: options.buildCommand ?? 'vp pack',
			dependsOn: [
				...baseDeps,
				...(webOptions ? ['compile-web'] : []),
				...(options.compileDependsOn ?? []),
			],
			cache: pluxelTaskCache({ output: buildOutput }),
		},
		'check-types': {
			command: DEFAULT_TYPECHECK_COMMAND,
			dependsOn: [...baseDeps, ...(options.typecheckDependsOn ?? [])],
			cache: pluxelTaskCache(typecheckExclusions.length > 0 ? { input: typecheckExclusions } : {}),
		},
	}
}

export type PluxelStandalonePluginTasksOptions = Readonly<{
	/** Command for `compile`. @defaultValue 'vp pack' */
	buildCommand?: string
	/** Output globs cached by `compile`. @defaultValue ['dist/**'] */
	buildOutput?: NonNullable<ViteTaskCache['output']>
	/** Generate and cache `.pluxel/i18n/**` via `prepare-i18n` before build/test/typecheck. */
	i18n?: boolean
	/** Command for `check-tests`. @defaultValue 'vp test run' */
	testCommand?: string
	/** Set true only if this package's tests consume compiled `dist/` outputs instead of source. */
	testDependsOnSelfCompile?: boolean
}>

/** Standard root Vite+ tasks for a standalone publishable plugin repository. */
export function pluxelStandalonePluginTasks(
	options: PluxelStandalonePluginTasksOptions = {},
): Record<string, ViteTask> {
	const buildOutput = options.buildOutput ?? ['dist/**']
	const i18nDeps: NonNullable<ViteTask['dependsOn']> = options.i18n ? ['prepare-i18n'] : []
	const testDeps: NonNullable<ViteTask['dependsOn']> = [
		...i18nDeps,
		...(options.testDependsOnSelfCompile ? ['compile'] : []),
	]
	const buildOutputExclusions = collectOutputExclusions(buildOutput)
	const testExclusions = options.testDependsOnSelfCompile ? [] : buildOutputExclusions

	return {
		...(options.i18n ? { 'prepare-i18n': i18nTask({ workspaceBase: false }) } : {}),
		compile: {
			command: options.buildCommand ?? 'vp pack',
			...(i18nDeps.length > 0 ? { dependsOn: i18nDeps } : {}),
			cache: pluxelTaskCache({ output: buildOutput }, { workspaceBase: false }),
		},
		'check-tests': {
			command: options.testCommand ?? 'vp test run',
			...(testDeps.length > 0 ? { dependsOn: testDeps } : {}),
			cache: pluxelTaskCache(testExclusions.length > 0 ? { input: testExclusions } : {}, {
				workspaceBase: false,
			}),
		},
		'check-types': {
			command: DEFAULT_TYPECHECK_COMMAND,
			...(i18nDeps.length > 0 ? { dependsOn: i18nDeps } : {}),
			cache: pluxelTaskCache(
				buildOutputExclusions.length > 0 ? { input: buildOutputExclusions } : {},
				{ workspaceBase: false },
			),
		},
		'governance:check': { command: 'pluxel workspace doctor', cache: false },
		// `compile` already runs `lintPluginPackage` and emits `dist/control/index.d.mts`.
		'verify:checks': {
			command: 'vp fmt --check && vp lint --type-aware --type-check',
			dependsOn: ['compile', ...i18nDeps],
			cache: false,
		},
		'check-workspace': {
			command: 'vp fmt --check && vp lint --type-aware --type-check',
			dependsOn: ['governance:check', 'compile', ...i18nDeps],
			cache: false,
		},
		'fix-workspace': {
			command: 'pluxel lint --fix && vp check --fix',
			...(i18nDeps.length > 0 ? { dependsOn: i18nDeps } : {}),
			cache: false,
		},
		'workspace:verify': {
			command: [],
			cache: false,
			dependsOn: ['governance:check', 'verify:checks', 'check-tests', 'compile'],
		},
	}
}

export type PluxelWorkspaceTasksOptions = Readonly<{
	/** Workspace root directory (typically `import.meta.dirname`). */
	root: string
	/**
	 * Primary host package name (for example `'@example/host'`).
	 * Built by `workspace:build` and excluded from `verify:prep` so type-aware lint runs
	 * in parallel with the full host bundle.
	 */
	host: string
	/** Additional `<pkg>#compile` tasks required by `workspace:build` beyond `<host>#compile`. */
	extraBuildTasks?: readonly string[]
	/** Additional package names excluded from `verify:prep` beyond `host`. */
	excludeFromPrep?: readonly string[]
	/**
	 * Optional repository governance script path relative to `root`, or `false` to skip it.
	 * Defaults to `'scripts/check-workspace-governance.mjs'` when present.
	 */
	governanceScript?: string | false
}>

/** Standard single-pass parallel Vite+ task graph for a Pluxel application monorepo root. */
export async function pluxelWorkspaceTasks(
	options: PluxelWorkspaceTasksOptions,
): Promise<Record<string, ViteTask>> {
	const root = options?.root?.trim()
	const host = options?.host?.trim()
	if (!root) throw new TypeError('[pluxel:workspace] `root` must be a non-empty path')
	if (!host) throw new TypeError('[pluxel:workspace] `host` must be a non-empty package name')

	const prepExcluded = [host, ...(options.excludeFromPrep ?? [])]
	const [i18nTasks, prepCompileTasks, testTasks] = await Promise.all([
		pluxelWorkspaceI18nTasks(root),
		pluxelWorkspaceCompileTasks(root, { exclude: prepExcluded }),
		pluxelWorkspaceTestTasks(root),
	])
	const governanceScript =
		options.governanceScript === false
			? undefined
			: (options.governanceScript ??
				(existsSync(join(root, 'scripts', 'check-workspace-governance.mjs'))
					? 'scripts/check-workspace-governance.mjs'
					: undefined))
	const governanceCommand = governanceScript
		? `pluxel workspace doctor && node ${governanceScript}`
		: 'pluxel workspace doctor'
	const fixCommand = governanceScript
		? `pluxel lint --workspace --fix && vp check --fix && node ${governanceScript}`
		: 'pluxel lint --workspace --fix && vp check --fix'

	return {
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
			dependsOn: [`${host}#compile`, ...(options.extraBuildTasks ?? [])],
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
}

async function workspaceMembers(root: string) {
	const { loadWorkspaceInfo, readRawManifest } = await loadWorkspaceRuntime()
	const workspace = await loadWorkspaceInfo(root)
	return workspace.packageDirs
		.filter((dir) => dir !== workspace.root)
		.map((dir) => ({ dir, manifest: readRawManifest(join(dir, 'package.json')).data }))
}

/** Select test tasks from pnpm members, preserving package-specific commands and hooks. */
export async function pluxelWorkspaceTestTasks(root: string): Promise<string[]> {
	const tasks: string[] = []
	for (const { dir, manifest } of await workspaceMembers(root)) {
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
export async function pluxelWorkspaceI18nTasks(root: string): Promise<string[]> {
	const tasks: string[] = []
	for (const { dir, manifest } of await workspaceMembers(root)) {
		if (!existsSync(join(dir, 'project.inlang', 'settings.json'))) continue
		if (!manifest.name) {
			throw new Error(`Missing package name for i18n project in ${dir}/package.json`)
		}
		tasks.push(`${manifest.name}#prepare-i18n`)
	}
	return tasks
}

/** Select compile/build tasks for workspace members with a `build` script, preserving custom scripts and hooks. */
export async function pluxelWorkspaceCompileTasks(
	root: string,
	options: { exclude?: readonly string[] } = {},
): Promise<string[]> {
	const excluded = new Set(options.exclude)
	const tasks: string[] = []
	for (const { dir, manifest } of await workspaceMembers(root)) {
		const { name, scripts } = manifest
		if (!scripts?.build) continue
		if (!name) throw new Error(`Missing package name for build script in ${dir}/package.json`)
		if (excluded.has(name)) continue
		const task =
			scripts.build === 'vp run compile' && !scripts.prebuild && !scripts.postbuild
				? 'compile'
				: 'build'
		tasks.push(`${name}#${task}`)
	}
	return tasks
}
