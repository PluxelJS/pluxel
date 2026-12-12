import { availableParallelism } from 'node:os'
import { defineConfig } from 'vitest/config'

const SHARED_CONDITIONS = ['development', '@pluxel/source', 'node', 'import', 'module', 'default']
const BASE_EXCLUDE = ['node_modules/**', 'dist/**', '**/*.d.ts', '.*/**']

// Workbench integration suites read the real built packages/workbench/dist/public bundle.
const INTEGRATION_WORKBENCH_TESTS = [
	'tests/production-workbench-boundary.test.ts',
	'tests/standalone-workbench-selection.test.ts',
]

// Core integration suites spawn native TS7 compilers, tsdown, Vite, or Module Federation builds
// without depending on @pluxel/workbench#compile.
const INTEGRATION_CORE_TESTS = [
	'tests/application-plugin.test.ts',
	'tests/command-sdk.test.ts',
	'tests/control.test.ts',
	'tests/dts-cache.test.ts',
	'tests/elysia-singleton.test.ts',
	'tests/headless-delivery.test.ts',
	'tests/i18n/compiler.test.ts',
	'tests/i18n/vite-build.test.ts',
	'tests/modules-application.test.ts',
	'tests/node-artifact-deployment-assembly.test.ts',
	'tests/plugin-build.test.ts',
	'tests/production-framework.test.ts',
	'tests/published-permissions.test.ts',
	'tests/script-inputs.test.ts',
	'tests/scripts.test.ts',
	'tests/service-control.test.ts',
	'tests/vite/**/*.test.ts',
	'tests/workbench-jsx-runtime.test.ts',
	'tests/workbench-semantic-lowering.test.ts',
]

const INTEGRATION_TESTS = [...INTEGRATION_CORE_TESTS, ...INTEGRATION_WORKBENCH_TESTS]

function selectedProjects(argv = process.argv): string[] {
	const selected: string[] = []
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!
		if (arg === '--project' && argv[index + 1]) selected.push(argv[++index]!)
		else if (arg.startsWith('--project=')) selected.push(arg.slice('--project='.length))
	}
	return selected
}

function resolveMaxWorkers(): number {
	const explicit = Number.parseInt(process.env.PLUXEL_TEST_MAX_WORKERS ?? '', 10)
	if (Number.isInteger(explicit) && explicit > 0) return explicit
	const cores = availableParallelism()
	const selected = selectedProjects()
	if (selected.length > 0 && selected.every((name) => name === 'unit')) {
		return Math.max(1, Math.min(4, cores))
	}
	if (
		process.env.CI ||
		(selected.length > 0 &&
			selected.every((name) => name === 'integration-core' || name === 'integration-workbench'))
	) {
		return Math.max(1, Math.min(2, cores))
	}
	return 1
}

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
		maxWorkers: resolveMaxWorkers(),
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
