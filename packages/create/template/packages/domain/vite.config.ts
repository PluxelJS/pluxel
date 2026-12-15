import { defineConfig } from 'vite-plus'
import { pluxelMemberTasks } from '@pluxel/rolldown/config'

export default defineConfig({
	pack: {
		entry: { index: 'src/index.ts' },
		dts: false,
		format: ['esm'],
		sourcemap: false,
		clean: true,
	},
	run: {
		tasks: pluxelMemberTasks(),
	},
})
