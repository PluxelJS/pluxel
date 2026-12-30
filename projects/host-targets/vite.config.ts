import { repositoryTasks } from '../../scripts/vite-tasks'
import { defineConfig, lazyPlugins } from 'vite-plus'

export default defineConfig(({ command, isPreview, mode }) => {
	const node = command === 'build' && mode === 'node'
	const dev = command === 'serve' && !isPreview
	return {
		root: import.meta.dirname,
		run: {
			tasks: repositoryTasks({
				'prepare-dev': {
					command: [],
					cache: false,
					dependsOn: [
						{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] },
					],
				},
				compile: {
					command: [],
					dependsOn: ['compile-web', 'compile-node'],
					cache: false,
				},
				'compile-web': {
					command: 'vp build',
					dependsOn: ['prepare-dev'],
					cache: {
						env: ['VITE_GREETING_NAME'],
						output: ['dist/client/**', 'dist/cloudflare/**', '.wrangler/deploy/config.json'],
					},
				},
				'compile-node': {
					command: 'vp build --mode node',
					dependsOn: ['prepare-dev'],
					cache: { output: ['dist/node/**'] },
				},
				'check-smoke': {
					command: 'node scripts/smoke.mjs',
					dependsOn: ['prepare-dev'],
					cache: false,
				},
				'check-types': {
					command: [
						'tsrs --noEmit --pretty false',
						'tsrs --noEmit --pretty false -p src/cloudflare',
					],
					dependsOn: ['prepare-dev'],
				},
			}),
		},
		build: {
			target: 'esnext',
			...(node ? { ssr: 'src/node-main.ts', outDir: 'dist/node', copyPublicDir: false } : {}),
		},
		worker: {
			format: 'es',
			plugins() {
				return [
					(
						import(import.meta.resolve('@pluxel/rolldown/vite')) as Promise<
							typeof import('@pluxel/rolldown/vite')
						>
					).then(({ pluxelVite }) => pluxelVite({ target: 'embedded' })),
				]
			},
		},
		plugins: lazyPlugins(async () => {
			const { pluxelVite } = (await import(
				import.meta.resolve('@pluxel/rolldown/vite')
			)) as typeof import('@pluxel/rolldown/vite')
			if (node) return [pluxelVite({ environments: ['ssr'], target: 'node' })]

			const { cloudflare } = await import('@cloudflare/vite-plugin')
			const edge = cloudflare({ viteEnvironment: { name: 'cloudflare' }, persistState: false })
			if (isPreview) return [edge]
			if (!dev) return [edge, pluxelVite({ environments: ['cloudflare'], target: 'cloudflare' })]

			const { demoDevelopment } = (await import(
				import.meta.resolve('./vite.dev.ts')
			)) as typeof import('./vite.dev')
			return [edge, ...demoDevelopment(import.meta.dirname)]
		}),
	}
})
