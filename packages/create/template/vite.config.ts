import { defineConfig } from 'vite-plus'
import { pluxelWorkspaceTasks } from '@pluxel/rolldown/config'
import fmt from './oxfmt.config'
import lint from './oxlint.config'

export default defineConfig({
	fmt,
	lint,
	run: {
		cache: { scripts: false, tasks: true },
		tasks: await pluxelWorkspaceTasks({
			root: import.meta.dirname,
			host: '@example/host',
		}),
	},
})
