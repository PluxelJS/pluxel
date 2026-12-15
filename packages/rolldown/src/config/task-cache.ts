import type { UserConfig as VitePlusConfig } from 'vite-plus'

export type ViteTask = Exclude<
	NonNullable<NonNullable<VitePlusConfig['run']>['tasks']>[string],
	string | string[]
>

export type ViteTaskCache = Exclude<ViteTask['cache'], boolean | undefined>

export type ViteTaskInputRule = NonNullable<ViteTaskCache['input']>[number]

export const PLUXEL_TASK_UNTRACKED_ENV = [
	'CHOKIDAR_INTERVAL',
	'CHOKIDAR_USEPOLLING',
	'PLUXEL_TEST_MAX_WORKERS',
	'PNPM_CONFIG_PM_ON_FAIL',
	'PNPM_CONFIG_WORKSPACE_DIR',
] as const

export function isAutoInputRule(rule: ViteTaskInputRule): rule is { auto: boolean } {
	return typeof rule === 'object' && rule !== null && 'auto' in rule
}

/**
 * Expand a cached output glob such as `dist/**` or `web/dist/**` into both its
 * file exclusion (`!web/dist/**`) and every ancestor directory exclusion (`!web`, `!web/dist`)
 * so Vite Task's directory traversal does not invalidate cache keys on clean vs warm builds.
 */
export function outputExclusionPatterns(pattern: string): string[] {
	const patterns = [`!${pattern}`]
	if (pattern.endsWith('/**')) {
		const segments = pattern.slice(0, -3).split('/').filter(Boolean)
		for (let i = 1; i <= segments.length; i++) {
			patterns.push(`!${segments.slice(0, i).join('/')}`)
		}
	}
	return patterns
}

export function collectOutputExclusions(
	outputs: readonly NonNullable<ViteTaskCache['output']>[number][],
	retainedInputs: readonly ViteTaskInputRule[] = [],
): NonNullable<ViteTaskCache['input']> {
	const retainedPrefixes = new Set<string>()
	const recordRetained = (pattern: string) => {
		const cleaned = pattern.replace(/^\.\//, '')
		if (!cleaned || cleaned.startsWith('!')) return
		retainedPrefixes.add(cleaned)
	}
	for (const rule of outputs) {
		if (typeof rule === 'string' && rule.startsWith('!')) recordRetained(rule.slice(1))
		else if (
			typeof rule === 'object' &&
			rule !== null &&
			'pattern' in rule &&
			rule.pattern.startsWith('!')
		) {
			recordRetained(rule.pattern.slice(1))
		}
	}
	for (const rule of retainedInputs) {
		if (typeof rule === 'string') recordRetained(rule)
		else if (typeof rule === 'object' && rule !== null && 'pattern' in rule) {
			recordRetained(rule.pattern)
		}
	}
	const hasRetainedUnder = (dir: string): boolean => {
		const prefix = `${dir}/`
		for (const candidate of retainedPrefixes) {
			if (candidate === dir || candidate.startsWith(prefix)) return true
		}
		return false
	}

	const exclusions: NonNullable<ViteTaskCache['input']> = []
	const seen = new Set<string>()
	const push = (rule: string | { pattern: string; base: 'package' | 'workspace' }) => {
		const key = typeof rule === 'string' ? `package:${rule}` : `${rule.base}:${rule.pattern}`
		if (seen.has(key)) return
		seen.add(key)
		exclusions.push(rule)
	}
	for (const rule of outputs) {
		const rawPattern =
			typeof rule === 'string' ? rule : 'pattern' in rule ? rule.pattern : undefined
		if (!rawPattern || rawPattern.startsWith('!')) continue
		const dirRoot = rawPattern.endsWith('/**')
			? rawPattern.slice(0, -3).replace(/^\.\//, '')
			: undefined
		// When an explicit input or negated output lives inside this output directory,
		// skip auto-pruning the directory so Vite Task still tracks the retained input.
		if (dirRoot && hasRetainedUnder(dirRoot)) continue
		for (const pattern of outputExclusionPatterns(rawPattern)) {
			if (typeof rule === 'string') {
				push(pattern)
			} else if ('base' in rule) {
				push({ pattern, base: rule.base })
			}
		}
	}
	return exclusions
}

/** Shared Vite+ task cache inputs for workspace and standalone Pluxel packages. */
export function pluxelTaskCache(
	overrides: Partial<ViteTaskCache> = {},
	options: { workspaceBase?: boolean } = {},
): ViteTaskCache {
	const workspaceBase = options.workspaceBase ?? true
	const rawOverrideInputs = overrides.input ?? []
	const explicitInputsOnly = rawOverrideInputs.some((rule) => isAutoInputRule(rule) && !rule.auto)
	const overrideInputs = rawOverrideInputs.filter((rule) => !isAutoInputRule(rule))
	const outputExclusions = explicitInputsOnly
		? []
		: collectOutputExclusions(overrides.output ?? [], overrideInputs)

	const cacheExclusions = [
		'!**/node_modules/.vite/**',
		'!**/node_modules/.vite',
		'!**/node_modules/.vitest-cache/**',
		'!**/node_modules/.vitest-cache',
		'!**/.pluxel/plugin-artifacts/**',
		'!**/.pluxel/plugin-artifacts',
		'!**/.pluxel/workbench-generated/**',
		'!**/.pluxel/workbench-generated',
		'!**/.pluxel/vite-workbench-ui-cache/**',
		'!**/.pluxel/vite-workbench-ui-cache',
		'!**/tsconfig.tsbuildinfo',
	]

	const workspaceInputs: NonNullable<ViteTaskCache['input']> = workspaceBase
		? [
				{ pattern: '.gitignore', base: 'workspace' },
				'**/.gitignore',
				{ pattern: 'tsconfig*.json', base: 'workspace' },
				{ pattern: 'mise.toml', base: 'workspace' },
				{ pattern: '.ci/pluxel/pnpm-lock.yaml', base: 'workspace' },
				...cacheExclusions.map((pattern) => ({ pattern, base: 'workspace' as const })),
			]
		: [
				'**/.gitignore',
				'tsconfig*.json',
				'mise.toml',
				'.ci/pluxel/pnpm-lock.yaml',
				...cacheExclusions,
			]

	return {
		...overrides,
		input: [
			...(explicitInputsOnly ? [] : [{ auto: true }, ...outputExclusions]),
			...workspaceInputs,
			...overrideInputs,
		],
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
