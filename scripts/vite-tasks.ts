import type { UserConfig } from 'vite-plus'

type Task = Exclude<NonNullable<NonNullable<UserConfig['run']>['tasks']>[string], string | string[]>
type Cache = Exclude<Task['cache'], boolean | undefined>
type InputRule = NonNullable<Cache['input']>[number]

function isAutoRule(rule: InputRule): rule is { auto: boolean } {
	return typeof rule === 'object' && 'auto' in rule
}

function outputExclusionPatterns(pattern: string): string[] {
	const patterns = [`!${pattern}`]
	if (pattern.endsWith('/**')) {
		const segments = pattern.slice(0, -3).split('/').filter(Boolean)
		for (let i = 1; i <= segments.length; i++) {
			patterns.push(`!${segments.slice(0, i).join('/')}`)
		}
	}
	return patterns
}

// Package-specific commands, dependency edges and outputs belong in each vite.config.ts.
// This helper only supplies the shared workspace defaults, using native task names.
const dependencyBuilds = [
	{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] },
] satisfies Task['dependsOn']

const defaults: Record<string, Partial<Task>> = {
	compile: { dependsOn: dependencyBuilds, cache: { output: ['dist/**', 'public/**'] } },
	'compile-lib': { dependsOn: dependencyBuilds, cache: { output: ['dist/**'] } },
	'compile-web': { cache: { output: ['public/**'] } },
	'compile-plugin': { dependsOn: dependencyBuilds, cache: { output: ['dist/**', 'public/**'] } },
	'check-tests': {
		dependsOn: [...dependencyBuilds, '@pluxel/test#compile'],
		cache: { output: [] },
	},
	'check-types': { dependsOn: dependencyBuilds, cache: { output: [] } },
}

export function repositoryTasks(definitions: Record<string, string | Task>) {
	const tasks: Record<string, Task> = {}
	for (const [name, definition] of Object.entries(definitions)) {
		const task = typeof definition === 'string' ? { command: definition } : definition
		const base =
			defaults[name] ??
			(name.startsWith('check-tests-') ? defaults['check-tests'] : undefined) ??
			{}
		const baseCache = typeof base.cache === 'object' ? base.cache : {}
		const overrides = typeof task.cache === 'object' ? task.cache : {}
		const rawOverrideInputs = overrides.input ?? []
		const explicitInputsOnly = rawOverrideInputs.some((rule) => isAutoRule(rule) && !rule.auto)
		const overrideInputs = rawOverrideInputs.filter((rule) => !isAutoRule(rule))
		// A task's own outputs must be restorable into a clean checkout. Keep
		// dependency artifacts tracked. Explicit input rules own their exclusions.
		const outputInputs: NonNullable<Cache['input']> = []
		const seenOutputExclusions = new Set<string>()
		const pushOutputExclusion = (
			rule: string | { pattern: string; base: 'package' | 'workspace' },
		) => {
			const key = typeof rule === 'string' ? `package:${rule}` : `${rule.base}:${rule.pattern}`
			if (seenOutputExclusions.has(key)) return
			seenOutputExclusions.add(key)
			outputInputs.push(rule)
		}
		for (const rule of overrides.input ? [] : (overrides.output ?? baseCache.output ?? [])) {
			if (typeof rule === 'string') {
				if (!rule.startsWith('!')) {
					for (const pattern of outputExclusionPatterns(rule)) pushOutputExclusion(pattern)
				}
			} else if ('pattern' in rule && !rule.pattern.startsWith('!')) {
				for (const pattern of outputExclusionPatterns(rule.pattern)) {
					pushOutputExclusion({ ...rule, pattern })
				}
			}
		}
		const cache: Cache | false =
			task.cache === false
				? false
				: {
						...baseCache,
						...overrides,
						input: [
							...(explicitInputsOnly ? [] : [{ auto: true }, ...outputInputs]),
							{ pattern: 'tsconfig.json', base: 'workspace' },
							...(name === 'check-tests' || name.startsWith('check-tests-')
								? [{ pattern: 'oxlint.config.ts', base: 'workspace' as const }]
								: []),
							...(name === 'check-types'
								? [{ pattern: '!**/tsconfig.tsbuildinfo', base: 'workspace' as const }]
								: []),
							...overrideInputs,
							{ pattern: '!**/.pluxel/plugin-artifacts/**', base: 'workspace' },
							{ pattern: '!**/.pluxel/workbench-generated/**', base: 'workspace' },
							{ pattern: '!**/.pluxel/workbench-generated', base: 'workspace' },
							{ pattern: '!**/node_modules/.vite/**', base: 'workspace' },
							{ pattern: '!**/node_modules/.vite', base: 'workspace' },
							{ pattern: '!**/node_modules/.vitest-cache/**', base: 'workspace' },
							{ pattern: '!**/node_modules/.vitest-cache', base: 'workspace' },
							{ pattern: 'mise.toml', base: 'workspace' },
							{ pattern: 'scripts/vite-tasks.ts', base: 'workspace' },
							...(name.startsWith('compile')
								? [{ pattern: 'scripts/pack.mjs', base: 'workspace' as const }]
								: []),
						],
						env: [
							...new Set([
								'NODE_ENV',
								'CI',
								'PLUXEL_DISABLE_ARTIFACT_CACHE',
								...(overrides.env ?? []),
							]),
						],
						untrackedEnv: [
							'CHOKIDAR_INTERVAL',
							'CHOKIDAR_USEPOLLING',
							'PLUXEL_TEST_MAX_WORKERS',
							'PNPM_CONFIG_PM_ON_FAIL',
							'PNPM_CONFIG_WORKSPACE_DIR',
						],
					}
		tasks[name] = { ...base, ...task, dependsOn: task.dependsOn ?? base.dependsOn ?? [], cache }
	}
	return tasks
}
