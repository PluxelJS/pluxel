import { defineConfig } from 'vite-plus/pack'

export default defineConfig({
	exports: {
		devExports: '@pluxel/source',
	},
	entry: {
		index: './src/index.ts',
		internal: './src/internal.ts',
	},
	dts: {
		tsconfig: './tsconfig.build.json',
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
