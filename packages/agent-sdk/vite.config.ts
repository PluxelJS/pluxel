import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	pack: {
		entry: {
			index: './src/index.ts',
			host: './src/host.ts',
			'internal/cli': './src/internal-cli.ts',
			'internal/client': './src/internal-client.ts',
		},
		exports: { devExports: '@pluxel/source' },
		deps: { neverBundle: [/^@pluxel\//] },
		format: ['esm'],
		dts: {
			tsconfig: './tsconfig.build.json',
		},
		clean: true,
		sourcemap: true,
	},
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'vp pack',
				dependsOn: ['@pluxel/host#compile', '@pluxel/rolldown#compile', '@pluxel/services#compile'],
				cache: { output: ['dist/**'] },
			},
			'check-types': 'tsc --noEmit --pretty false',
			'check-tests': { command: 'vp test run', dependsOn: ['compile'] },
		}),
	},
})
