import { defineConfig } from 'vite-plus/pack'

// The transport admission rules are a pure metadata leaf; compiling them keeps package
// builds independent of the Workbench runtime and its downstream Services build.
const inlineRuntimeDeps = [
	'@rolldown/pluginutils',
	'fdir',
	'pathe',
	'@pluxel/workbench/internal/transport',
	'@pluxel/host/internal/shared-runtime',
]

export default defineConfig({
	exports: {
		customExports(exports, { isPublish }) {
			const { './oxlint-plugin': _fixer, ...publicEntries } = exports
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
		onlyBundle: inlineRuntimeDeps,
		neverBundle: ['@pluxel/core', '@pluxel/core/*', 'rolldown', 'rolldown/*', 'vite', 'vite/*'],
	},
	entry: {
		index: 'src/application.ts',
		'internal/agent': 'src/inspect/index.ts',
		'internal/control-inspection': 'src/control/inspection.ts',
		control: 'src/control/index.ts',
		scripts: 'src/scripts.ts',
		build: 'src/cli/index.ts',
		'internal/cli': 'src/internal-cli.ts',
		'internal/vite': 'src/vite/internal.ts',
		'internal/vite-database': 'src/vite/database-source.ts',
		database: 'src/database/index.ts',
		distribution: 'src/distribution/index.ts',
		plugins: 'src/rolldown/index.ts',
		'resolver/oxc': 'src/resolver/oxc.ts',
		'workbench/artifact': 'src/workbench/artifact.ts',
		vite: 'src/vite/index.ts',
		'vite/environment': 'src/vite/environment.ts',
		'vite/declaration': 'src/plugin-artifact/declaration.ts',
		'vite/paraglide': 'src/vite/paraglide.ts',
		'vite/node-module': 'src/plugin-artifact/node-module.ts',
		'vite/source-graph': 'src/vite/source-graph.ts',
		'vite/workbench-ui': 'src/vite/workbench-ui.ts',
		'workspace/fs': 'src/workspace/fs-entry.ts',
		'workspace/info': 'src/workspace/info-entry.ts',
		'workspace/starter': 'src/workspace/starter.ts',
		'workspace/vite': 'src/workspace/vite.ts',
		'oxlint-plugin': 'src/workspace/oxlint/plugin.ts',
	},
	copy: ['schemas'],
	dts: {
		tsconfig: '../../tsconfig.rolldown-build.json',
		sourcemap: true,
		eager: true,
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
})
