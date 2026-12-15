import { availableParallelism } from 'node:os'
import { definePluxelVitestConfig } from '@pluxel/test/vitest'

function resolveMaxWorkers(): number {
	const explicit = Number.parseInt(process.env.PLUXEL_TEST_MAX_WORKERS ?? '', 10)
	if (Number.isInteger(explicit) && explicit > 0) return explicit
	const cap = process.env.CI ? 2 : 4
	return Math.max(1, Math.min(cap, availableParallelism()))
}

export default definePluxelVitestConfig({
	test: {
		pool: 'forks',
		maxWorkers: resolveMaxWorkers(),
		include: ['tests/**/*.test.ts', 'tests/**/*.spec.ts'],
		exclude: ['**/node_modules/**', '**/dist/**', 'templates/**', '**/.*/**'],
	},
	pluxel: {
		include: [
			'src/**/*.ts',
			'src/**/*.tsx',
			'tests/**/*.ts',
			'tests/**/*.tsx',
			'fsm/**/*.ts',
			'fsm/**/*.tsx',
			'parts/**/*.ts',
			'parts/**/*.tsx',
		],
		exclude: ['node_modules/**', 'dist/**', '**/*.d.ts', '.*/**'],
	},
})
