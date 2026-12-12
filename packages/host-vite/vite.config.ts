import packConfig from './tsdown.config'
import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

const baseTestDependsOn = [
	{
		task: 'compile',
		from: ['dependencies', 'devDependencies', 'peerDependencies'] as Array<
			'dependencies' | 'devDependencies' | 'peerDependencies'
		>,
	},
	'compile',
	'@pluxel/host#compile',
	'@pluxel/test#compile',
]

export default defineConfig({
	pack: packConfig,
	run: {
		tasks: repositoryTasks({
			'check-tests-unit': {
				command: 'vp test run --project unit',
				dependsOn: baseTestDependsOn,
			},
			'check-tests-integration': {
				command: 'vp test run --project integration',
				dependsOn: [
					...baseTestDependsOn,
					// Workspace setup fixtures link the built CLI, including its development resources.
					'@pluxel/cli#compile',
				],
			},
			'check-tests': {
				command: [],
				dependsOn: ['check-tests-unit', 'check-tests-integration'],
				cache: false,
			},
			compile: {
				command: 'vp pack',
				dependsOn: ['@pluxel/host#compile', '@pluxel/rolldown#compile'],
				cache: {
					output: ['dist/**'],
				},
			},
			'check-types': 'tsc --noEmit --pretty false',
		}),
	},
})
