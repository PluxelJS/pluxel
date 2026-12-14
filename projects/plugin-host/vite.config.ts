import { defineConfig, lazyPlugins } from 'vite-plus'
import { pluxelApplication } from '../../packages/rolldown/src/config/index.ts'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	pack: {
		entry: './src/app.ts',
		plugins: [pluxelApplication({ delivery: 'modules' })],
	},
	run: {
		tasks: {
			'prepare-dev': {
				command: 'node ../../scripts/check-worksplit-native.mjs ../../packages/workbench',
				cache: false,
				dependsOn: [
					'compile-report-card-css',
					{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] },
				],
			},
			...repositoryTasks({
				'compile-report-card-css': {
					command: 'node scripts/compile-report-card-css.mjs',
					cache: { output: ['src/showcase/report-card-css.ts'] },
				},
				compile: {
					command: 'vp pack',
					dependsOn: ['prepare-dev'],
				},
				'check-tests': {
					command: 'vp test run --config vitest.config.ts',
					dependsOn: ['compile'],
				},
				'check-types': {
					command: 'tsc --noEmit --pretty false',
					dependsOn: [
						'compile-report-card-css',
						{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] },
					],
				},
			}),
		},
	},
	appType: 'spa',
	server: { port: 3310 },
	ssr: { noExternal: ['@opentelemetry/resources'] },
	plugins: lazyPlugins(async () => {
		const { vitePreset } = (await import(
			import.meta.resolve('@pluxel/services/vite')
		)) as typeof import('@pluxel/services/vite')
		return [vitePreset({ entry: './src/app.ts', scripts: true })]
	}),
})
