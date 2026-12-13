import { defineConfig } from 'vite-plus/pack'

export default defineConfig({
	entry: {
		bytes: 'src/bytes/index.ts',
		cache: 'src/cache/index.ts',
		graph: 'src/graph/index.ts',
		iter: 'src/iter/index.ts',
		limit: 'src/limit/index.ts',
		resource: 'src/resource/index.ts',
		retry: 'src/retry/index.ts',
		singleflight: 'src/singleflight/index.ts',
		wait: 'src/wait/index.ts',
	},
	platform: 'neutral',
	target: 'es2022',
	tsconfig: 'tsconfig.build.json',
	dts: true,
	format: ['esm'],
	clean: true,
	treeshake: true,
	exports: { devExports: '@pluxel/source' },
})
