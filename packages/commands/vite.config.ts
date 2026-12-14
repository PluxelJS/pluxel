import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'
import { lazyPackPlugins } from '../rolldown/src/config/index'

export default defineConfig({
	pack: {
		plugins: [
			lazyPackPlugins(async () => {
				const { createServiceBuildPlugin } = await import('../rolldown/src/service-build')
				return createServiceBuildPlugin({ root: import.meta.dirname })
			}),
		],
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
	},
	run: {
		tasks: repositoryTasks({
			'check-tests': {
				command: 'vp test run',
				dependsOn: ['compile', '@pluxel/test#compile'],
			},
			'check-types': 'tsc --noEmit --pretty false',
			compile: {
				command: 'vp pack',
				dependsOn: ['@pluxel/core#compile'],
				cache: {
					output: ['dist/**'],
				},
			},
		}),
	},
})
