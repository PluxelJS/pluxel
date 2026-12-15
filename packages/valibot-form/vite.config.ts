import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	pack: {
		exports: {
			devExports: '@pluxel/source',
		},
		deps: {
			neverBundle: [
				'react',
				'react-dom',
				'@tanstack/react-form',
				'@mantine/core',
				'@mantine/hooks',
				'@dnd-kit/core',
				'@dnd-kit/sortable',
				'@dnd-kit/utilities',
				'@tabler/icons-react',
			],
		},
		entry: {
			index: './src/index.ts',
			web: './src/web/index.ts',
		},
		alias: {},
		dts: {
			tsconfig: './tsconfig.build.json',
		},
		format: ['esm'],
		sourcemap: true,
		clean: true,
		// 应该把该包内容交给外部引用，不需要在我们的构建产物里 minify。
		minify: false,
		treeshake: true,
		plugins: [],
	},
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'vp pack',
				dependsOn: [],
				cache: {
					output: ['dist/**'],
				},
			},
			'check-tests': 'vp test run',
			'check-types': 'tsc --noEmit --pretty false',
		}),
	},
})
