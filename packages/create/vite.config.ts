import { resolve } from 'node:path'
import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	pack: {
		entry: {
			create: './src/create.ts',
		},
		copy: [
			{
				// The fixed starter is a product asset. Local package installs are not: Vitest can
				// create node_modules/.vite-temp while template tests run, so copying the directory
				// would race those ephemeral files and accidentally publish local dependencies.
				from: [
					'template/**/*',
					'template/.github/**/*',
					// The dispatcher and source-install hooks belong to the target checkout.
					'template/.vite-hooks/pre-commit',
					'!template/**/node_modules/**',
				],
				to: 'dist/template',
				flatten: false,
			},
		],
		hooks: {
			// build:done is awaited after copy; the published template follows Tegami's versions.
			async 'build:done'() {
				const { syncTemplateCatalog } = await import('../cli/scripts/sync-template-catalog.mjs')
				await syncTemplateCatalog(resolve(import.meta.dirname, 'dist/template'))
			},
		},
		dts: false,
		exports: {
			bin: {
				'create-pluxel': './src/create.ts',
			},
			exclude: ['create'],
			inlinedDependencies: false,
			legacy: false,
		},
		format: ['esm'],
		platform: 'node',
		target: 'node26',
		clean: true,
		sourcemap: false,
		treeshake: true,
		outputOptions: {
			codeSplitting: false,
		},
	},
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
					'@pluxel/rolldown#compile',
				],
			},
			'check-types': 'tsc --noEmit --pretty false',
		}),
	},
})
