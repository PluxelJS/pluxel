import { defineConfig } from 'vite-plus/pack'

export default defineConfig({
	tsconfig: './tsconfig.json',
	entry: {
		index: 'src/index.ts',
		cli: 'src/cli.ts',
		workspace: 'src/workspace.ts',
		model: 'src/model.ts',
	},
	format: ['esm'],
	dts: false,
	sourcemap: false,
	clean: true,
	minify: true,
	treeshake: true,
	deps: { neverBundle: [/^@pluxel\//, /^@tiptap\//, 'valibot'] },
})
