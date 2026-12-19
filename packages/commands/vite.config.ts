import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'
import { servicePackage } from '../rolldown/src/config/pack'

export default defineConfig({
	pack: {
		plugins: [servicePackage(import.meta.dirname)],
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
			prebuild: './src/prebuild.ts',
			argv: './src/argv.ts',
			manifest: './src/manifest.ts',
			capnweb: './src/capnweb.ts',
			mcp: './src/mcp.ts',
			typebox: './src/typebox.ts',
		},
		dts: {
			tsconfig: './tsconfig.build.json',
		},
		format: ['esm'],
		fixedExtension: true,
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
				dependsOn: ['@pluxel/core#compile', '@pluxel/rolldown#compile'],
				cache: {
					output: ['dist/**'],
				},
			},
		}),
	},
})
