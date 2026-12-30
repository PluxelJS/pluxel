import { defineConfig } from 'vite-plus'
import { pluginPackage } from '../../packages/rolldown/src/config/index.ts'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	pack: {
		entry: { index: 'src/index.ts' },
		platform: 'neutral',
		target: 'es2024',
		fixedExtension: false,
		plugins: [pluginPackage()],
	},
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'node scripts/bundle.mjs',
				cache: {
					input: [
						{ auto: false },
						'src/**',
						'scripts/bundle.mjs',
						'package.json',
						'tsconfig.json',
						{ pattern: 'packages/{core,host,agent-sdk}/dist/**', base: 'workspace' },
						{ pattern: 'projects/host-targets/plugins/dist/**', base: 'workspace' },
						{ pattern: 'pnpm-lock.yaml', base: 'workspace' },
					],
					output: ['build/runtime/**'],
				},
			},
			'compile-plugin': 'vp pack',
			'check-types': {
				command: [
					'tsrs --noEmit --pretty false',
					'tsrs --noEmit --pretty false --project scripts/fixtures',
				],
			},
			// Invokes git clone, Cargo, and the compiled Rust/LLRT host binary outside Vite Task's inputs.
			'check-smoke': {
				command: ['node scripts/prepare-runtime.mjs', 'node scripts/check-smoke.mjs'],
				dependsOn: ['compile'],
				cache: false,
			},
		}),
	},
})
