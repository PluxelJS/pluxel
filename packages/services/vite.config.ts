import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'
import { pluginPackage } from '../rolldown/src/config/index'

const runtimeEntries = {
	plugins: './src/plugins.ts',
	management: './src/management/index.ts',
	'management/client': './src/management/client.ts',
	'management/protocol': './src/management/protocol.ts',
	'management/react': './src/management/react.ts',
	'management/session': './src/management/web/session/index.ts',
	'management/product': './src/management/product-contract.ts',
	'management/access': './src/management/access.ts',
	'management/endpoint': './src/management/endpoint.ts',
	'management/http': './src/management/http.ts',
	'management/internal': './src/management/internal.ts',
	'management/internal/http': './src/management/http-internal.ts',
	'management/internal/test': './src/management/test-internal.ts',
	preset: './src/preset.ts',
	'internal/test': './src/internal-test.ts',
	sources: './src/sources.ts',
	internal: './src/internal.ts',
	pg: './src/pg.ts',
	'pg/node-postgres': './src/database/pg/node-postgres.ts',
	'pg/pglite': './src/database/pg/pglite.ts',
	sqlite: './src/sqlite.ts',
	'sqlite/libsql': './src/database/sqlite/libsql.ts',
	'sqlite/d1': './src/database/sqlite/d1.ts',
	'sqlite/d1/migrate': './src/database/sqlite/d1-migrate.ts',
	elysia: './src/elysia.ts',
	'elysia/node': './src/elysia-node.ts',
	node: './src/node.ts',
	workers: './src/workers.ts',
	permissions: './src/permissions.ts',
	'permissions/define': './src/permissions/define.mts',
}

const devViteEntries = {
	vite: './src/vite.ts',
	'elysia/vite': './src/development/elysia.ts',
	'node/vite': './src/development/node.ts',
}

export default defineConfig({
	pack: [
		{
			plugins: [pluginPackage()],
			deps: {
				// Keep the declarations in an ESM module for consumer-side tree shaking.
				neverBundle: ['./permissions/define.mjs'],
			},
			entry: runtimeEntries,
			format: ['esm'],
			dts: { tsconfig: './tsconfig.build.json' },
			clean: true,
			treeshake: true,
		},
		{
			deps: {
				// Keep Pluxel package imports (including @pluxel/services/internal & /sources) external
				// so development Vite entries share runtime service tokens and never merge chunks back into runtime entries.
				neverBundle: [/^@pluxel\//],
			},
			entry: devViteEntries,
			format: ['esm'],
			dts: { tsconfig: './tsconfig.build.json' },
			clean: false,
			treeshake: true,
		},
	],
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'vp pack',
				dependsOn: [
					'@pluxel/commands#compile',
					'@pluxel/host#compile',
					'@pluxel/host-vite#compile',
					'@pluxel/rolldown#compile',
				],
				cache: {
					input: [
						'packages/workbench/package.json',
						'packages/workbench/tsconfig.json',
						'packages/workbench/src/**',
						'!packages/services/dist/**',
						'!packages/services/public/**',
						'.gitignore',
						'packages/services/**/.gitignore',
					].map((pattern) => ({ pattern, base: 'workspace' as const })),
				},
			},
			'check-tests-unit': {
				command: 'vp test run --project unit',
				dependsOn: [
					'compile',
					{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] },
					'@pluxel/test#compile',
				],
			},
			'check-tests-integration': {
				command: 'vp test run --project integration',
				dependsOn: [
					'compile',
					{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] },
					'@pluxel/test#compile',
				],
			},
			'check-tests': {
				command: [],
				dependsOn: ['check-tests-unit', 'check-tests-integration'],
				cache: false,
			},
			'check-types':
				'tsrs --noEmit --pretty false && tsrs --noEmit --pretty false -p tsconfig.isolated-declarations.json',
		}),
	},
})
