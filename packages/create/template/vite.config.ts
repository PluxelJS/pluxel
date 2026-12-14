import { definePluxelWorkspaceConfig } from '@pluxel/rolldown/workspace/starter'
import { defineConfig } from 'vite-plus'
import fmt from './oxfmt.config'
import lint from './oxlint.config'

export default defineConfig(
	await definePluxelWorkspaceConfig({
		fmt,
		lint,
		pluxel: {
			root: import.meta.dirname,
			host: '@example/host',
		},
	}),
)
