import packConfig from './tsdown.config'
import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	pack: packConfig,
	run: {
		tasks: repositoryTasks({
			'check-tests-unit': {
				command: 'vp test run --project unit',
				dependsOn: [
					'compile',
					'@pluxel/core#compile',
					'@pluxel/host#compile',
					'valibot-form#compile',
					'@pluxel/test#compile',
				],
				cache: { output: [] },
			},
			'check-tests-core': {
				command: 'vp test run --project integration-core',
				dependsOn: [
					'compile',
					'@pluxel/core#compile',
					'@pluxel/host#compile',
					'@pluxel/host-vite#compile',
					'@pluxel/commands#compile',
					'@pluxel/services#compile',
					'@pluxel/agent-sdk#compile',
					'valibot-form#compile',
					'@pluxel/test#compile',
				],
				// Container bind mounts must see the caller's temporary directory too.
				cache: { env: ['PLUXEL_HEADLESS_IMAGE', 'TMPDIR'], output: [] },
			},
			'check-tests-workbench': {
				command: 'vp test run --project integration-workbench',
				dependsOn: [
					'compile',
					'@pluxel/core#compile',
					'@pluxel/host#compile',
					'@pluxel/commands#compile',
					'@pluxel/services#compile',
					'@pluxel/workbench#compile',
					'@pluxel/test#compile',
				],
				cache: { output: [] },
			},
			'check-tests': {
				command: [],
				dependsOn: ['check-tests-unit', 'check-tests-core', 'check-tests-workbench'],
				cache: false,
			},
			compile: {
				command: 'vp pack',
				dependsOn: ['@pluxel/host#compile', 'valibot-form#compile'],
				cache: {
					input: [
						'tsconfig.rolldown-build.json',
						'packages/workbench/package.json',
						'packages/host/package.json',
						'packages/host/src/shared-runtime.ts',
						'packages/host/src/native-import.ts',
						'packages/workbench/src/workbench/shared-transport.ts',
						'packages/workbench/src/workbench/entry-options.ts',
						'!packages/rolldown/dist/**',
					].map((pattern) => ({ pattern, base: 'workspace' as const })),
					output: ['dist/**'],
				},
			},
			'check-types': 'tsc --noEmit --pretty false',
		}),
	},
})
