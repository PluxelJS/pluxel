import { defineConfig, type UserConfig } from 'vite-plus'
import { pluginPackage } from '../../packages/rolldown/src/config/index.ts'
import { repositoryTasks } from '../../scripts/vite-tasks'

type Task = Exclude<NonNullable<NonNullable<UserConfig['run']>['tasks']>[string], string | string[]>

const dependencyBuilds = [
	{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] },
	'@pluxel/plugin-typst#compile',
] satisfies Task['dependsOn']

export default defineConfig({
	pack: {
		entry: {
			index: 'src/index.ts',
			cli: 'src/cli.ts',
			workspace: 'src/workspace.ts',
			model: 'src/model.ts',
		},
		deps: { neverBundle: [/^@tiptap\//, 'valibot'] },
		plugins: [pluginPackage()],
	},
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'vp pack',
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
