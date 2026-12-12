import { pluginPackage } from '@pluxel/rolldown'
import { defineConfig } from 'vite-plus/pack'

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

export default defineConfig([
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
])
