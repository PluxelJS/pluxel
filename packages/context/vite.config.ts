import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	pack: {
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
			'check-tests': 'vp test run',
			compile: 'vp pack',
			'check-types': 'tsc --noEmit --pretty false',
		}),
	},
})
