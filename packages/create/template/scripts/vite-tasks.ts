import type { UserConfig } from 'vite-plus'

type Task = Exclude<NonNullable<NonNullable<UserConfig['run']>['tasks']>[string], string | string[]>

export const checkCache = {
	input: [
		{ auto: true },
		{ pattern: '.gitignore', base: 'workspace' },
		'**/.gitignore',
		{ pattern: 'tsconfig.base.json', base: 'workspace' },
		{ pattern: 'mise.toml', base: 'workspace' },
		{ pattern: '.ci/pluxel/pnpm-lock.yaml', base: 'workspace' },
	],
	env: ['CI', 'NODE_ENV', 'PLUXEL_SOURCE_MODE'],
	output: [],
} satisfies Exclude<Task['cache'], boolean | undefined>

/** Build dependencies before their consumers. */
export function buildTask(command: string): Task {
	return {
		command,
		dependsOn: [{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] }],
		cache: { ...checkCache, output: ['dist/**', 'web/dist/**'] },
	}
}

export function pluginConfig(...testPrerequisites: string[]): UserConfig {
	return {
		run: {
			tasks: {
				compile: buildTask('pluxel build'),
				'check-tests': {
					command: 'vp test run',
					dependsOn: ['compile', ...testPrerequisites],
					cache: checkCache,
				},
				'check-types': { command: 'tsc --noEmit --pretty false', cache: checkCache },
			},
		},
	}
}
