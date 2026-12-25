import { pluxelVite } from '@pluxel/rolldown/vite'
import { defineConfig } from 'vitest/config'

const pluxelConditions = ['@pluxel/source', 'node', 'development', 'default']
// External modules run in Node; upstream bundler-only ESM exports may omit extensions.
const externalConditions = ['node', 'default']

export default defineConfig({
	resolve: {
		conditions: pluxelConditions,
		externalConditions,
	},
	ssr: {
		resolve: {
			conditions: pluxelConditions,
			externalConditions,
		},
	},
	plugins: [
		pluxelVite({
			exclude: [
				'**/node_modules/**',
				'**/dist/**',
				'**/.*/**',
				// Tests raw runtime lowering ABI rejection on manually constructed, intentionally malformed classes.
				'**/tests/plugins/PluginLoweringAbi.test.ts',
			],
		}),
	],
	test: {
		environment: 'node',
		exclude: ['node_modules/**', 'dist/**', '**/*.d.ts', '.*/**'],
	},
})
