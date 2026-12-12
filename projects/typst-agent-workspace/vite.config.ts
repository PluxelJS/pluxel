import { defineConfig, type UserConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'
import pack from './tsdown.config'

type Task = Exclude<NonNullable<NonNullable<UserConfig['run']>['tasks']>[string], string | string[]>

const dependencyBuilds = [
	{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] },
	'@pluxel/plugin-typst#compile',
] satisfies Task['dependsOn']

export default defineConfig({
	pack,
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'pluxel build',
				dependsOn: dependencyBuilds,
				cache: { output: ['dist/**'] },
			},
			'check-types': {
				command: 'tsc --noEmit --pretty false',
				dependsOn: dependencyBuilds,
			},
			'check-tests': {
				command: 'vp test run',
				dependsOn: ['compile', ...dependencyBuilds],
				cache: {
					env: ['TYPST_FONT_FILES'],
					input: ['!.artifacts/**'],
				},
			},
		}),
	},
})
