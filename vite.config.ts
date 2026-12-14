import { defineConfig } from 'vite-plus'
import fmt from './oxfmt.config'
import lint from './oxlint.config'
import { createRootTasks } from './scripts/root-tasks'

export default defineConfig(() => ({
	fmt,
	lint,
	run: {
		cache: { scripts: false, tasks: true },
		tasks: createRootTasks(),
	},
}))
