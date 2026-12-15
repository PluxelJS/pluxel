import { defineConfig } from 'vite-plus'
import { pluginPackage, pluxelStandalonePluginTasks } from '@pluxel/rolldown/config'
import fmt from './oxfmt.config'
import lint from './oxlint.config'

export default defineConfig({
	fmt,
	lint,
	pack: {
		tsconfig: './tsconfig.build.json',
		entry: { index: 'src/{{pluginName}}.ts' },
		dts: true,
		plugins: [pluginPackage()],
	},
	run: {
		cache: { scripts: false, tasks: true },
		tasks: pluxelStandalonePluginTasks(),
	},
})
