import { availableParallelism } from 'node:os'
import { definePluxelVitestConfig } from '@pluxel/test/vitest'

const BASE_EXCLUDE = ['node_modules/**', 'dist/**', '**/*.d.ts', '.*/**']

// Integration suites spawn real Vite servers, PGlite/SQLite engines, native compilers, or installed CLI processes.
const INTEGRATION_TESTS = [
	'tests/installed/agent.test.ts',
	'tests/vite/workbench-hmr.test.ts',
	'tests/vite/recovery.test.ts',
	'tests/vite/runtime.test.ts',
	'tests/vite/node-artifact-hmr.test.ts',
	'tests/vite/database.test.ts',
	'tests/vite/node-carrier.test.ts',
	'tests/vite/service-singletons.test.ts',
	'tests/management/script-execution.test.ts',
	'tests/services/database-service.test.ts',
	'tests/database-host.test.ts',
	'tests/database-backend-failures.test.ts',
	'tests/database-pg-generation.test.ts',
	'tests/sqlite-d1.test.ts',
	'tests/sqlite-local.test.ts',
	'tests/node-compiler.test.ts',
]

function isUnitOnlyInvocation(argv = process.argv): boolean {
	const selected: string[] = []
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!
		if (arg === '--project' && argv[index + 1]) selected.push(argv[++index]!)
		else if (arg.startsWith('--project=')) selected.push(arg.slice('--project='.length))
	}
	return selected.length > 0 && selected.every((name) => name === 'unit')
}

function resolveMaxWorkers(): number {
	const explicit = Number.parseInt(process.env.PLUXEL_TEST_MAX_WORKERS ?? '', 10)
	if (Number.isInteger(explicit) && explicit > 0) return explicit
	const cores = availableParallelism()
	if (isUnitOnlyInvocation()) return Math.max(1, Math.min(4, cores))
	return process.env.CI ? Math.max(1, Math.min(2, cores)) : 1
}

export default definePluxelVitestConfig({
	oxc: { decorator: { legacy: true } },
	test: {
		pool: 'forks',
		maxWorkers: resolveMaxWorkers(),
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
