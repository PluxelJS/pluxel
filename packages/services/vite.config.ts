import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'node ../../scripts/pack.mjs',
				dependsOn: [
					'@pluxel/commands#compile',
					'@pluxel/host#compile',
					'@pluxel/host-vite#compile',
				],
				cache: {
					input: [
						'packages/workbench/package.json',
						'packages/workbench/tsconfig.json',
						'packages/workbench/src/**',
						'!packages/services/dist/**',
						'!packages/services/public/**',
						'.gitignore',
						'packages/services/**/.gitignore',
					].map((pattern) => ({ pattern, base: 'workspace' as const })),
				},
			},
			'check-tests-unit': {
				command: 'vp test run --project unit',
				dependsOn: [
					'compile',
					{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] },
					'@pluxel/test#compile',
				],
			},
			'check-tests-integration': {
				command: 'vp test run --project integration',
				// The independently installed CLI fixture must honor the caller’s temporary filesystem.
				cache: { env: ['TMPDIR', 'TEMP', 'TMP'] },
				dependsOn: [
					'compile',
					'@pluxel/cli#compile',
					{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] },
					'@pluxel/test#compile',
				],
			},
			'check-tests': {
				command: [],
				dependsOn: ['check-tests-unit', 'check-tests-integration'],
				cache: false,
			},
			'check-types': 'tsc --noEmit --pretty false',
		}),
	},
})
