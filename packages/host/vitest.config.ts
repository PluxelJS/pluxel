import { definePluxelVitestConfig } from '@pluxel/test/vitest'

const BASE_EXCLUDE = ['node_modules/**', 'dist/**', '**/*.d.ts', '.*/**']

// Integration suites run Vite/Rolldown builds, Miniflare workerd isolates, or child-process harnesses.
const INTEGRATION_TESTS = [
	'tests/vault-release.test.ts',
	'tests/cloudflare/**/*.test.ts',
	'tests/browser/runtime.test.ts',
	'tests/agent/portability.test.ts',
	'tests/agent/control-delivery.test.ts',
	'tests/deployment/shared-capnweb.test.ts',
	'tests/deployment/shared-store.test.ts',
]

// Browser suites launch Chromium via Playwright.
const BROWSER_TESTS = ['tests/browser/storage.test.ts']

export default definePluxelVitestConfig({
	pluxel: { include: ['src/**/*.{ts,tsx}', 'tests/**/*.{ts,tsx}', 'bench/deployment.bench.ts'] },
	oxc: { decorator: { legacy: true } },
	test: {
		passWithNoTests: false,
		projects: [
			{
				extends: true,
				test: {
					name: 'unit',
					include: ['tests/**/*.test.ts'],
					exclude: [...BASE_EXCLUDE, ...INTEGRATION_TESTS, ...BROWSER_TESTS],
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
			{
				extends: true,
				test: {
					name: 'browser',
					include: BROWSER_TESTS,
					exclude: BASE_EXCLUDE,
				},
			},
		],
	},
})
