import { definePluxelVitestConfig, resolvePluxelVitestMaxWorkers } from '@pluxel/test/vitest'

export default definePluxelVitestConfig({
	test: {
		pool: 'forks',
		maxWorkers: resolvePluxelVitestMaxWorkers(),
		include: ['tests/**/*.test.ts', 'tests/**/*.spec.ts'],
		exclude: ['**/node_modules/**', '**/dist/**', 'templates/**', '**/.*/**'],
	},
	pluxel: {
		include: ['src/**/*.ts', 'src/**/*.tsx', 'tests/**/*.ts', 'tests/**/*.tsx'],
		exclude: ['node_modules/**', 'dist/**', '**/*.d.ts', '.*/**'],
	},
})
