import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../../scripts/vite-tasks'

export default defineConfig({
	run: {
		tasks: repositoryTasks({
			compile: 'pluxel build',
			'check-types': 'tsc --noEmit --pretty false',
		}),
	},
})
