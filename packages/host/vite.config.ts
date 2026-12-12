import packConfig from './tsdown.config'
import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	pack: packConfig,
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'vp pack',
				dependsOn: ['@pluxel/core#compile'],
				cache: {
					input: ['!dist/**', '!tests/**'],
					output: ['dist/**'],
				},
			},
			'check-types':
				'tsc --noEmit --pretty false && tsc --project tsconfig.control.json --pretty false',
			'check-tests-unit': 'vp test run --project unit',
			'check-tests-integration': 'vp test run --project integration',
			'check-tests-browser': {
				command: 'vp test run --project browser',
				cache: {
					env: ['PLAYWRIGHT_WS_ENDPOINT', 'PLAYWRIGHT_BROWSERS_PATH', 'XDG_CACHE_HOME'],
				},
			},
			'check-tests-node': {
				command: [],
				dependsOn: ['check-tests-unit', 'check-tests-integration'],
				cache: false,
			},
			'check-tests': {
				command: [],
				dependsOn: ['check-tests-node', 'check-tests-browser'],
				cache: false,
			},
		}),
	},
})
