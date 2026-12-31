import { definePluxelVitestConfig, resolvePluxelVitestMaxWorkers } from '@pluxel/test/vitest'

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

export default definePluxelVitestConfig({
	oxc: { decorator: { legacy: true } },
	test: {
		pool: 'forks',
		passWithNoTests: false,
		maxWorkers: resolvePluxelVitestMaxWorkers({ unitProjects: ['unit'] }),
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
