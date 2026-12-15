import { defineConfig } from 'vitest/config'

const SHARED_CONDITIONS = ['development', '@pluxel/source', 'node', 'import', 'module', 'default']

export default defineConfig({
	resolve: {
		conditions: SHARED_CONDITIONS,
	},
	ssr: {
		resolve: {
			conditions: SHARED_CONDITIONS,
		},
	},
	test: {
		pool: 'forks',
		maxWorkers: 1,
		passWithNoTests: false,
		include: ['tests/installed/**/*.smoke.ts'],
		exclude: ['node_modules/**', 'dist/**', '**/*.d.ts', '.*/**'],
	},
})
