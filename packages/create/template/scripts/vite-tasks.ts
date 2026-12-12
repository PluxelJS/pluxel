import { definePluxelPluginTasks, pluxelTaskCache } from '@pluxel/rolldown/workspace/starter'
import type { UserConfig } from 'vite-plus'

type Task = Exclude<NonNullable<NonNullable<UserConfig['run']>['tasks']>[string], string | string[]>

export const checkCache = pluxelTaskCache()

/** Build dependencies before their consumers. */
export function buildTask(command: string): Task {
	return {
		command,
		dependsOn: [{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] }],
		cache: pluxelTaskCache({ output: ['dist/**', 'web/dist/**'] }),
	}
}

export function libraryTasks(): Record<string, Task> {
	return definePluxelPluginTasks({
		buildCommand: 'vp pack',
		buildOutput: ['dist/**'],
	})
}

export function pluginConfig(...testPrerequisites: string[]): UserConfig {
	return {
		run: {
			tasks: definePluxelPluginTasks({ testPrerequisites }),
		},
	}
}
