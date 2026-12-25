import { defineConfig } from 'vite-plus'
import fmt from './oxfmt.config'
import lint from './oxlint.config'
import { createRootTasks } from './scripts/root-tasks'

export default defineConfig(() => ({
	fmt,
	lint,
	staged: {
		'*.{js,jsx,ts,tsx,cjs,mjs,mts,cts,md,mdx,json,jsonc,yaml,yml,toml,css,scss,html}':
			'vp check --no-error-on-unmatched-pattern',
	},
	run: {
		cache: { scripts: false, tasks: true },
		tasks: createRootTasks(),
	},
}))
