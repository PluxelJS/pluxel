import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	run: {
		tasks: repositoryTasks({
			'check-tests': {
				command: 'vp test run',
				dependsOn: ['compile', '@pluxel/test#compile'],
			},
			'check-types': 'tsc --noEmit --pretty false',
			compile: {
				command: 'node ../../scripts/pack.mjs',
				dependsOn: ['@pluxel/core#compile'],
				cache: {
					output: ['dist/**'],
				},
			},
		}),
	},
})
