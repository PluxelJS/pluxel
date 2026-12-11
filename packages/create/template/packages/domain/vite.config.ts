import packConfig from './tsdown.config'
import { defineConfig } from 'vite-plus'
import { libraryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	pack: packConfig,
	run: {
		tasks: libraryTasks(),
	},
})
