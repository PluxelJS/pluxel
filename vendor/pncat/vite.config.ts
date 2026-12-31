import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	run: {
		tasks: repositoryTasks({
			'check-types': 'tsrs --noEmit --pretty false',
			'check-tests': 'vp test run',
		}),
	},
})
