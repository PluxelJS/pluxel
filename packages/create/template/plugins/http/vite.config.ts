import { defineConfig } from 'vite-plus'
import { pluginPackage, pluxelMemberTasks } from '@pluxel/rolldown/config'

export default defineConfig({
	pack: {
		entry: ['src/index.ts'],
		plugins: [pluginPackage()],
	},
	run: {
		tasks: pluxelMemberTasks(),
	},
})
