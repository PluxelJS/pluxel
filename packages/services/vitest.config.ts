import { definePluxelVitestConfig, resolvePluxelVitestMaxWorkers } from '@pluxel/test/vitest'

const BASE_EXCLUDE = ['node_modules/**', 'dist/**', '**/*.d.ts', '.*/**', 'tests/installed/**']

// Integration suites spawn real Vite servers, PGlite/SQLite engines, or native compilers.
const INTEGRATION_TESTS = [
	'tests/vite/workbench-hmr.test.ts',
	'tests/vite/recovery.test.ts',
	'tests/vite/runtime.test.ts',
	'tests/vite/node-artifact-hmr.test.ts',
	'tests/vite/database.test.ts',
	'tests/vite/node-carrier.test.ts',
	'tests/vite/service-singletons.test.ts',
	'tests/management/script-execution.test.ts',
	'tests/services/database-service.test.ts',
	'tests/database-backend-failures.test.ts',
	'tests/sqlite-d1.test.ts',
	'tests/sqlite-local.test.ts',
	'tests/node-compiler.test.ts',
]

export default definePluxelVitestConfig({
	oxc: { decorator: { legacy: true } },
	test: {
		pool: 'forks',
		maxWorkers: resolvePluxelVitestMaxWorkers({ unitProjects: ['unit'] }),
		passWithNoTests: false,
		projects: [
			{
				extends: true,
				test: {
					name: 'unit',
					include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
					exclude: [...BASE_EXCLUDE, ...INTEGRATION_TESTS],
				},
			},
			{
				extends: true,
				test: {
					name: 'integration',
					include: INTEGRATION_TESTS,
					exclude: BASE_EXCLUDE,
				},
			},
		],
	},
})
