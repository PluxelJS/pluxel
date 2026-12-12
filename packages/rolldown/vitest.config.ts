import { availableParallelism } from 'node:os'
import { defineConfig } from 'vitest/config'

const SHARED_CONDITIONS = ['development', '@pluxel/source', 'node', 'import', 'module', 'default']
const BASE_EXCLUDE = ['node_modules/**', 'dist/**', '**/*.d.ts', '.*/**']

// Integration suites spawn native TS7 compilers, tsdown, Vite, or Module Federation builds.
// Keep them in a dedicated project so unit tests can run in parallel without paying serial overhead.
const INTEGRATION_TESTS = [
	'tests/application-plugin.test.ts',
	'tests/build-runner-cleanup.test.ts',
	'tests/command-sdk.test.ts',
	'tests/control.test.ts',
	'tests/distribution.test.ts',
	'tests/dts-cache.test.ts',
	'tests/elysia-singleton.test.ts',
	'tests/headless-delivery.test.ts',
	'tests/i18n/compiler.test.ts',
	'tests/i18n/vite-build.test.ts',
	'tests/modules-application.test.ts',
	'tests/node-artifact-deployment-assembly.test.ts',
	'tests/plugin-build.test.ts',
	'tests/production-framework.test.ts',
	'tests/production-workbench-boundary.test.ts',
	'tests/published-permissions.test.ts',
	'tests/script-inputs.test.ts',
	'tests/scripts.test.ts',
	'tests/service-control.test.ts',
	'tests/standalone-workbench-selection.test.ts',
	'tests/vite/**/*.test.ts',
	'tests/workbench-semantic-lowering.test.ts',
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
		// Unit-only runs can parallelize across workers; integration runs stay serial to bound peak memory.
		maxWorkers: isUnitOnlyInvocation() ? Math.max(1, Math.min(4, availableParallelism())) : 1,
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
					name: 'integration',
					include: INTEGRATION_TESTS,
					exclude: BASE_EXCLUDE,
				},
			},
		],
	},
})
