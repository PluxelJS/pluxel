import { defineConfig } from 'vite-plus'
import { pluginPackage } from '../../../packages/rolldown/src/config/index.ts'
import { repositoryTasks } from '../../../scripts/vite-tasks'

export default defineConfig({
	pack: {
		entry: { index: 'src/index.ts', probe: 'src/probe.ts' },
		platform: 'neutral',
		target: 'es2024',
		fixedExtension: false,
		plugins: [pluginPackage()],
	},
	run: {
		tasks: repositoryTasks({
			compile: 'vp pack',
			'check-types': 'tsc --noEmit --pretty false',
		}),
	},
})
