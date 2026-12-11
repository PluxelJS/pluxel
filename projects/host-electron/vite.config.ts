import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'
import pack from './tsdown.config'

export default defineConfig({
	pack,
	run: {
		tasks: repositoryTasks({
			compile: 'pluxel build',
			'check-types': 'tsc --noEmit --pretty false',
		}),
	},
})
