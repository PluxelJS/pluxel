import { resolvePluxelVitestMaxWorkers } from '@pluxel/test/vitest'
import { defineConfig } from 'vitest/config'

const SHARED_CONDITIONS = ['development', '@pluxel/source', 'node', 'import', 'module', 'default']
const BASE_EXCLUDE = ['node_modules/**', 'dist/**', '**/*.d.ts', '.*/**', 'tests/installed/**']

// Workbench integration suites read the real built packages/workbench/dist/public bundle.
const INTEGRATION_WORKBENCH_TESTS = [
	'tests/production-workbench-boundary.test.ts',
	'tests/standalone-workbench-selection.test.ts',
]

// Core integration suites spawn native TS7 compilers, tsdown, Vite, or Module Federation builds
// without depending on @pluxel/workbench#compile.
const INTEGRATION_CORE_TESTS = [
	'tests/application-plugin.test.ts',
	'tests/control.test.ts',
	'tests/dts-cache.test.ts',
	'tests/elysia-singleton.test.ts',
	'tests/i18n/compiler.test.ts',
	'tests/i18n/vite-build.test.ts',
	'tests/modules-application.test.ts',
	'tests/node-artifact-deployment-assembly.test.ts',
	'tests/permissions-published-contract.test.ts',
	'tests/plugin-build.test.ts',
	'tests/production-framework.test.ts',
	'tests/script-inputs.test.ts',
	'tests/scripts.test.ts',
	'tests/service-control.test.ts',
	'tests/vite/**/*.test.ts',
	'tests/workbench-jsx-runtime.test.ts',
	'tests/workbench-semantic-lowering.test.ts',
]

const INTEGRATION_TESTS = [...INTEGRATION_CORE_TESTS, ...INTEGRATION_WORKBENCH_TESTS]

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
		// Child processes strictly isolate process.chdir, vi.stubEnv, and MF build globals.
		pool: 'forks',
		maxWorkers: resolvePluxelVitestMaxWorkers({
			unitProjects: ['unit'],
			integrationProjects: ['integration-core', 'integration-workbench'],
		}),
		// Integration tests build real MF artifacts; upstream otherwise skips its Vite plugin.
		env: { MFE_VITE_NO_TEST_ENV_CHECK: 'true' },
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
					name: 'integration-core',
					include: INTEGRATION_CORE_TESTS,
					exclude: BASE_EXCLUDE,
				},
			},
			{
				extends: true,
				test: {
					name: 'integration-workbench',
					include: INTEGRATION_WORKBENCH_TESTS,
					exclude: BASE_EXCLUDE,
				},
			},
		],
	},
})
