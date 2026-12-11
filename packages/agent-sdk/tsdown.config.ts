import { defineConfig } from 'vite-plus/pack'
export default defineConfig({
	entry: {
		index: './src/index.ts',
		host: './src/host.ts',
		'internal/cli': './src/internal-cli.ts',
		'internal/client': './src/internal-client.ts',
	},
	exports: { devExports: '@pluxel/source' },
	deps: { neverBundle: [/^@pluxel\//] },
	format: ['esm'],
	dts: {
		tsconfig: './tsconfig.build.json',
	},
	clean: true,
	sourcemap: true,
})
