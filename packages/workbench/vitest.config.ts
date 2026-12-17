import { availableParallelism } from 'node:os'
import { resolve } from 'pathe'
import { i18nVitePlugin } from '@pluxel/rolldown/internal/i18n'
import { pluxelVite } from '@pluxel/rolldown/vite'
import { PLUXEL_UI_DEDUPE_PACKAGES } from './shell/ui-vite-config'
import { definePluxelVitestConfig } from '@pluxel/test/vitest'
import { configDefaults, defineConfig, type ViteUserConfig } from 'vitest/config'

const PACKAGE_ROOT = import.meta.dirname
const WORKSPACE_ROOT = resolve(PACKAGE_ROOT, '../..')
const SHELL_ROOT = resolve(PACKAGE_ROOT, 'shell')
const SHELL_CONDITIONS = ['development', '@pluxel/source', 'node', 'import', 'module', 'default']
const SHELL_INLINE_DEPS = ['@pluxel/workbench', '@material/material-color-utilities']

function resolveMaxWorkers(): number {
	const explicit = Number.parseInt(process.env.PLUXEL_TEST_MAX_WORKERS ?? '', 10)
	if (Number.isInteger(explicit) && explicit > 0) return explicit
	const cores = availableParallelism()
	if (process.env.CI) return Math.max(1, Math.min(2, cores))
	return Math.max(2, Math.min(4, cores))
}

function createShellProject(options: {
	name: string
	environment: 'node' | 'jsdom'
	isolate: boolean
	include: string[]
	exclude?: string[]
	extraPlugins?: NonNullable<ViteUserConfig['plugins']>
}): ViteUserConfig & { extends: false } {
	return {
		extends: false,
		root: SHELL_ROOT,
		cacheDir: resolve(WORKSPACE_ROOT, `node_modules/.vite/workbench-${options.name}`),
		plugins: [i18nVitePlugin({ root: PACKAGE_ROOT }), ...(options.extraPlugins ?? [])],
		resolve: {
			conditions: SHELL_CONDITIONS,
			dedupe: [...PLUXEL_UI_DEDUPE_PACKAGES],
		},
		ssr: {
			resolve: {
				conditions: SHELL_CONDITIONS,
			},
			noExternal: SHELL_INLINE_DEPS,
		},
		test: {
			name: options.name,
			environment: options.environment,
			isolate: options.isolate,
			include: options.include,
			exclude: [...configDefaults.exclude, ...(options.exclude ?? [])],
			server: {
				deps: { inline: SHELL_INLINE_DEPS },
			},
		},
	}
}

const packageConfig = definePluxelVitestConfig({
	oxc: { decorator: { legacy: true } },
	cacheDir: resolve(WORKSPACE_ROOT, 'node_modules/.vite/workbench-vitest'),
	test: {
		name: 'package',
		include: ['tests/**/*.test.{ts,tsx}'],
	},
	pluxel: {
		include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
		exclude: ['node_modules/**', 'dist/**', '**/*.d.ts'],
	},
})
const { maxWorkers: _packageMaxWorkers, ...packageTest } = packageConfig.test ?? {}

export default defineConfig({
	test: {
		maxWorkers: resolveMaxWorkers(),
		passWithNoTests: false,
		projects: [
			{
				...packageConfig,
				extends: false,
				root: PACKAGE_ROOT,
				test: packageTest,
			},
			createShellProject({
				name: 'shell-node',
				environment: 'node',
				isolate: false,
				include: [
					'tests/**/*.test.ts',
					'tests/plugins/dependencies/plugin-dependency-detail.test.tsx',
				],
			}),
			createShellProject({
				name: 'shell-ui-unit',
				environment: 'jsdom',
				isolate: false,
				include: ['tests/**/*.ui.test.tsx'],
				extraPlugins: pluxelVite({
					root: resolve(WORKSPACE_ROOT, 'packages/services'),
					packageJsonPath: resolve(WORKSPACE_ROOT, 'packages/services/package.json'),
					include: ['**/src/plugins/vault/workbench.ts'],
				}),
			}),
			createShellProject({
				name: 'shell-ui-integration',
				environment: 'jsdom',
				isolate: true,
				include: ['tests/**/*.test.tsx'],
				exclude: [
					'tests/**/*.ui.test.tsx',
					'tests/plugins/dependencies/plugin-dependency-detail.test.tsx',
				],
			}),
		],
	},
})
