import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

const inlineRuntimeDeps = ['@platformatic/vfs', 'fs-fixture']

export default defineConfig({
	pack: {
		// This package ships as a bundled dev tool (Vitest preset + transforms).
		exports: {
			devExports: '@pluxel/source',
			legacy: false,
		},
		deps: {
			neverBundle: ['@pluxel/rolldown', '@pluxel/rolldown/*'],
			onlyBundle: inlineRuntimeDeps,
		},
		entry: {
			index: './src/index.ts',
			fixtures: './src/fixtures.ts',
			vitest: './src/vitest.ts',
			unsafe: './src/unsafe.ts',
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
		outputOptions: (options, format) => {
			if (format !== 'cjs') return options
			return {
				...options,
				exports: 'named',
			}
		},
	},
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'vp pack',
				dependsOn: [
					'@pluxel/rolldown#compile',
					'@pluxel/services#compile',
					'@pluxel/workbench#compile',
				],
				cache: {
					output: ['dist/**'],
				},
			},
			'check-tests': { command: 'vp test run --config vitest.config.ts', dependsOn: ['compile'] },
			'check-types': 'tsc -p tsconfig.json --noEmit',
		}),
	},
})
