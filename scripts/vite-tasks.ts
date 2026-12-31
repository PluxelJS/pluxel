import {
	collectOutputExclusions,
	isAutoInputRule,
	PLUXEL_TASK_UNTRACKED_ENV,
	type ViteTask as Task,
	type ViteTaskCache as Cache,
} from '../packages/rolldown/src/config/task-cache'

// Package-specific commands, dependency edges and outputs belong in each vite.config.ts.
// This helper only supplies the shared workspace defaults, using native task names.
const dependencyBuilds = [
	{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] },
] satisfies Task['dependsOn']

export const TYPECHECK_COMMAND = 'tsrs --noEmit --pretty false'

const defaults: Record<string, Partial<Task>> = {
	compile: { dependsOn: dependencyBuilds, cache: { output: ['dist/**', 'public/**'] } },
	'compile-lib': { dependsOn: dependencyBuilds, cache: { output: ['dist/**'] } },
	'compile-web': { cache: { output: ['public/**'] } },
	'compile-plugin': { dependsOn: dependencyBuilds, cache: { output: ['dist/**', 'public/**'] } },
	'check-tests': { dependsOn: dependencyBuilds, cache: { output: [] } },
	'check-types': {
		command: TYPECHECK_COMMAND,
		dependsOn: dependencyBuilds,
		cache: { output: [] },
	},
}

export function repositoryTasks(
	definitions: Record<string, string | Partial<Task>>,
): Record<string, Task> {
	const tasks: Record<string, Task> = {}
	for (const [name, definition] of Object.entries(definitions)) {
		const task = typeof definition === 'string' ? { command: definition } : definition
		const base =
			defaults[name] ??
			(name.startsWith('check-tests-') ? defaults['check-tests'] : undefined) ??
			{}
		const command = task.command ?? base.command
		if (command === undefined) {
			throw new TypeError(`Missing command for repository task "${name}"`)
		}
		const baseCache = typeof base.cache === 'object' ? base.cache : {}
		const overrides = typeof task.cache === 'object' ? task.cache : {}
		const rawOverrideInputs = overrides.input ?? []
		const explicitInputsOnly = rawOverrideInputs.some((rule) => isAutoInputRule(rule) && !rule.auto)
		const overrideInputs = rawOverrideInputs.filter((rule) => !isAutoInputRule(rule))
		// A task's own outputs must be restorable into a clean checkout. Keep
		// dependency artifacts tracked. Explicit input rules own their exclusions.
		const outputInputs = explicitInputsOnly
			? []
			: collectOutputExclusions(overrides.output ?? baseCache.output ?? [], overrideInputs)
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
							{ pattern: '!**/.pluxel/plugin-artifacts', base: 'workspace' },
							{ pattern: '!**/.pluxel/workbench-generated/**', base: 'workspace' },
							{ pattern: '!**/.pluxel/workbench-generated', base: 'workspace' },
							{ pattern: '!**/node_modules/.vite/**', base: 'workspace' },
							{ pattern: '!**/node_modules/.vite', base: 'workspace' },
							{ pattern: '!**/node_modules/.vitest-cache/**', base: 'workspace' },
							{ pattern: '!**/node_modules/.vitest-cache', base: 'workspace' },
							{ pattern: 'mise.toml', base: 'workspace' },
							{ pattern: 'scripts/vite-tasks.ts', base: 'workspace' },
							{ pattern: 'packages/rolldown/src/config/task-cache.ts', base: 'workspace' },
						],
						env: [
							...new Set([
								'NODE_ENV',
								'CI',
								'PLUXEL_DISABLE_ARTIFACT_CACHE',
								...(overrides.env ?? []),
							]),
						],
						untrackedEnv: [...PLUXEL_TASK_UNTRACKED_ENV],
					}
		tasks[name] = {
			...base,
			...task,
			command,
			dependsOn: task.dependsOn ?? base.dependsOn ?? [],
			cache,
		}
	}
	return tasks
}
