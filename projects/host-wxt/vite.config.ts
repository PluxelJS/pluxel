import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	run: {
		tasks: repositoryTasks({
			'prepare-dev': {
				command: [],
				dependsOn: [
					'@pluxel/host-vite#compile',
					'@pluxel/rolldown#compile',
					'valibot-form#compile',
				],
			},
			prepare: {
				command: 'wxt prepare',
				dependsOn: [],
				cache: { output: ['.wxt/**'] },
			},
			compile: {
				command: 'wxt build',
				dependsOn: ['prepare'],
				cache: { output: ['.output/chrome-mv3/**'] },
			},
			'check-types': {
				command: 'tsc --noEmit --pretty false',
				dependsOn: ['prepare'],
			},
			'check-tests': { command: 'vp test run', dependsOn: [] },
			'check-smoke': {
				command: 'node scripts/smoke.mjs',
				dependsOn: ['prepare-dev'],
				cache: false,
			},
		}),
	},
})
