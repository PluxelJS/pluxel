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
	dts: { eager: true, sourcemap: true },
	clean: true,
	sourcemap: true,
})
