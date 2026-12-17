import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	pack: {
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
		plugins: [
			{
				name: 'pluxel:disposable-declaration-references',
				renderChunk(code, chunk) {
					if (!chunk.fileName.endsWith('.d.ts')) return null
					if (!code.includes('Symbol.asyncDispose') && !code.includes('Symbol.dispose')) return null
					const reference = '/// <reference lib="esnext.disposable" />'
					return code.startsWith(reference) ? null : { code: `${reference}\n${code}`, map: null }
				},
			},
		],
		dts: true,
		format: ['esm'],
		clean: true,
		treeshake: true,
		exports: { devExports: '@pluxel/source' },
	},
	run: {
		tasks: repositoryTasks({
			compile: 'vp pack',
			'check-types': 'tsc --noEmit --pretty false',
			'check-tests': {
				command: 'vp test run && node tests/installed-package.smoke.mjs',
				dependsOn: ['compile'],
				cache: {
					output: [],
					input: [
						{ auto: false },
						'src/**',
						'tests/**',
						'examples/**',
						'dist/**',
						'package.json',
						'tsconfig.json',
						'vitest.config.ts',
						{ pattern: 'pnpm-lock.yaml', base: 'workspace' },
					],
				},
			},
		}),
	},
})
