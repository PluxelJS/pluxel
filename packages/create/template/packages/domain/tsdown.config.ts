import { defineConfig } from 'vite-plus/pack'

export default defineConfig({
	entry: { index: 'src/index.ts' },
	dts: false,
	format: ['esm'],
	sourcemap: false,
	clean: true,
})
