import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

const inlineThirdPartyDeps = ['pathe']
// The transport admission rules are a pure metadata leaf; compiling them keeps package
// builds independent of the Workbench runtime and its downstream Services build.
const inlineRuntimeDeps = [
	...inlineThirdPartyDeps,
	'@pluxel/workbench/internal/transport',
	'@pluxel/host/internal/shared-runtime',
]

export default defineConfig({
	pack: {
		exports: {
			customExports(exports, { isPublish }) {
				const { './oxlint-plugin': _plugin, ...publicEntries } = exports
				return {
					...publicEntries,
					'./distribution/schema.json': isPublish
						? './dist/schemas/pluxel-distribution-v1.schema.json'
						: './schemas/pluxel-distribution-v1.schema.json',
				}
			},
			devExports: '@pluxel/source',
		},
		deps: {
			alwaysBundle: inlineRuntimeDeps,
			onlyBundle: inlineThirdPartyDeps,
			neverBundle: [
				'@pluxel/core',
				'@pluxel/core/*',
				'@pluxel/rolldown',
				'@pluxel/rolldown/*',
				'rolldown',
				'rolldown/*',
				'vite',
				'vite/*',
			],
		},
		entry: {
			index: 'src/index.ts',
			config: 'src/config/index.ts',
			'internal/agent': 'src/inspect/index.ts',
			'internal/control-inspection': 'src/control/inspection.ts',
			control: 'src/control/index.ts',
			scripts: 'src/scripts.ts',
			'internal/cli': 'src/internal-cli.ts',
			'internal/database-migrations': 'src/database/vite-plugin.ts',
			'internal/i18n': 'src/i18n/internal.ts',
			'internal/node-artifact': 'src/artifacts/node-artifact.ts',
			'internal/pack-runtime': 'src/tsdown/pack-runtime.ts',
			'internal/typecheck': 'src/typescript/typecheck.ts',
			'internal/vite': 'src/vite/internal.ts',
			'internal/workbench-ui': 'src/workbench/ui.ts',
			'internal/workspace': 'src/workspace/internal-entry.ts',
			database: 'src/database/index.ts',
			distribution: 'src/distribution/index.ts',
			prebuild: 'src/prebuild/index.ts',
			'resolver/oxc': 'src/resolver/oxc.ts',
			'workbench/artifact': 'src/workbench/artifact.ts',
			vite: 'src/vite/index.ts',
			'oxlint-plugin': 'src/lint/oxlint-plugin.ts',
		},
		copy: ['schemas'],
		dts: {
			tsconfig: '../../tsconfig.rolldown-build.json',
		},
		env: {
			BUILD: 'true',
			DEV: 'false',
			NODE_ENV: 'production',
		},
		format: ['esm'],
		sourcemap: true,
		clean: true,
		minify: true,
		treeshake: true,
		inputOptions: {
			resolve: { conditionNames: ['@pluxel/source', 'import', 'node', 'default'] },
			transform: {
				assumptions: {
					setPublicClassFields: true,
				},
				typescript: {
					removeClassFieldsWithoutInitializer: true,
				},
			},
		},
	},
	run: {
		tasks: repositoryTasks({
			'check-tests-unit': {
				command: 'vp test run --project unit',
				dependsOn: [
					'compile',
					'@pluxel/core#compile',
					'@pluxel/host#compile',
					'valibot-form#compile',
					'@pluxel/test#compile',
				],
				cache: { output: [] },
			},
			'check-tests-core': {
				command: 'vp test run --project integration-core',
				dependsOn: [
					'compile',
					'@pluxel/core#compile',
					'@pluxel/host#compile',
					'@pluxel/host-vite#compile',
					'@pluxel/commands#compile',
					'@pluxel/services#compile',
					'@pluxel/agent-sdk#compile',
					'valibot-form#compile',
					'@pluxel/test#compile',
				],
				cache: { output: [] },
			},
			'check-tests-workbench': {
				command: 'vp test run --project integration-workbench',
				dependsOn: [
					'compile',
					'@pluxel/core#compile',
					'@pluxel/host#compile',
					'@pluxel/commands#compile',
					'@pluxel/services#compile',
					'@pluxel/workbench#compile',
					'@pluxel/test#compile',
				],
				cache: { output: [] },
			},
			'check-tests': {
				command: [],
				dependsOn: ['check-tests-unit', 'check-tests-core', 'check-tests-workbench'],
				cache: false,
			},
			compile: {
				command: 'vp pack',
				dependsOn: ['@pluxel/host#compile', 'valibot-form#compile'],
				cache: {
					input: [
						'tsconfig.rolldown-build.json',
						'packages/workbench/package.json',
						'packages/host/package.json',
						'packages/host/src/shared-runtime.ts',
						'packages/host/src/native-import.ts',
						'packages/workbench/src/workbench/shared-transport.ts',
						'packages/workbench/src/workbench/entry-options.ts',
						'packages/workbench/src/workbench/icon-glyph.ts',
						'packages/workbench/src/workbench/icon-names.ts',
						'!packages/rolldown/dist/**',
					].map((pattern) => ({ pattern, base: 'workspace' as const })),
					output: ['dist/**'],
				},
			},
			'check-types': {},
		}),
	},
})
