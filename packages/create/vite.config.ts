import packConfig from './tsdown.config'
import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	pack: packConfig,
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'vp pack',
				dependsOn: ['@pluxel/cli#compile'],
				cache: {
					input: [
						'packages/cli/scripts/sync-template-catalog.*',
						'packages/agent-sdk/package.json',
						'packages/cli/package.json',
						'packages/commands/package.json',
						'packages/core/package.json',
						'packages/host/package.json',
						'packages/host-vite/package.json',
						'packages/rolldown/package.json',
						'packages/services/package.json',
						'packages/test/package.json',
						'packages/workbench/package.json',
						'pnpm-workspace.yaml',
						'packages/cli/scripts/dependency-policy.*',
						'!packages/create/dist/**',
					].map((pattern) => ({ pattern, base: 'workspace' as const })),
					output: ['dist/**'],
				},
			},
			'check-tests': {
				command: 'vp test run --dir tests',
				dependsOn: [
					{
						task: 'compile',
						from: ['dependencies', 'devDependencies', 'peerDependencies'],
					},
					'compile',
					'@pluxel/test#compile',
				],
			},
			'check-types': 'tsc --noEmit --pretty false',
		}),
	},
})
