import { createServiceBuildPlugin } from '../rolldown/src/service-build'
import { defineConfig } from 'vite-plus/pack'

export default defineConfig({
	plugins: [createServiceBuildPlugin({ root: import.meta.dirname })],
	deps: { neverBundle: ['@pluxel/core', '@pluxel/core/*'] },
	exports: {
		devExports: '@pluxel/source',
		customExports(exports) {
			exports['./control'] = {
				types: './dist/control/index.d.mts',
				import: './dist/control/index.mjs',
				default: './dist/control/index.mjs',
			}
			return exports
		},
	},
	entry: {
		index: './src/index.ts',
		pluxel: './src/pluxel.ts',
		argv: './src/argv.ts',
		manifest: './src/manifest.ts',
		capnweb: './src/capnweb.ts',
		mcp: './src/mcp.ts',
		typebox: './src/typebox.ts',
	},
	dts: {
		tsconfig: './tsconfig.build.json',
		sourcemap: true,
		eager: true,
	},
	format: ['esm', 'cjs'],
	sourcemap: true,
	clean: true,
	minify: true,
	treeshake: true,
	inputOptions: {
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
