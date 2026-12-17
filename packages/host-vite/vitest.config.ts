import { availableParallelism } from 'node:os'
import { definePluxelVitestConfig } from '@pluxel/test/vitest'

const BASE_EXCLUDE = ['node_modules/**', 'dist/**', '**/*.d.ts', '.*/**']

// Integration suites own real Vite servers, filesystem watchers, TS7 checks, or CLI subprocesses.
const INTEGRATION_TESTS = [
	'tests/hmr-control.test.ts',
	'tests/partial-hmr-stripping.test.ts',
	'tests/control.test.ts',
	'tests/application-config.test.ts',
	'tests/environment-inputs.test.ts',
	'tests/run.test.ts',
	'tests/workspace-setup.test.ts',
	'tests/development-shutdown.test.ts',
	'tests/initial-host-failure.test.ts',
	'tests/initial-source-recovery.test.ts',
	'tests/vite.test.ts',
	'tests/sources-watch.test.ts',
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
		passWithNoTests: false,
		maxWorkers: resolveMaxWorkers(),
		projects: [
			{
				extends: true,
				test: {
					name: 'unit',
					include: ['tests/**/*.test.ts'],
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
	pluxel: {
		include: ['tests/**/*.test.ts'],
		exclude: BASE_EXCLUDE,
	},
})
