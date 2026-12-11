import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'
import pack from './tsdown.config'

export default defineConfig({
	pack,
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'node scripts/bundle.mjs',
				cache: { output: ['build/runtime/**'] },
			},
			'compile-plugin': 'pluxel build',
			'check-types': {
				command: [
					'tsc --noEmit --pretty false',
					'tsc --noEmit --pretty false --project scripts/fixtures',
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
