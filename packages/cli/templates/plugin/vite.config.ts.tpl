import { defineConfig } from 'vite-plus'
import { pluginPackage, pluxelStandalonePluginTasks } from '@pluxel/rolldown/config'
import fmt from './oxfmt.config'
import lint from './oxlint.config'

export default defineConfig({
	fmt,
	lint,
	staged: {
		'*.{js,jsx,ts,tsx,cjs,mjs,mts,cts,md,mdx,json,jsonc,yaml,yml,toml,css,scss,html}':
			'vp check --no-error-on-unmatched-pattern',
	},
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
