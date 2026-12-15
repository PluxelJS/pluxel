import { fileURLToPath } from 'node:url'
import { defineConfig, lazyPlugins } from 'vite-plus'
import { pluxelApplication, pluxelHostTasks } from '@pluxel/rolldown/config'

const webRoot = fileURLToPath(new URL('./web', import.meta.url))
const webEntry = fileURLToPath(new URL('./web/index.html', import.meta.url))
const entry = fileURLToPath(new URL('./src/app.ts', import.meta.url))

export default defineConfig({
	root: webRoot,
	appType: 'spa',
	build: {
		outDir: 'dist',
		emptyOutDir: true,
		manifest: true,
	},
	optimizeDeps: {
		entries: [webEntry],
	},
	plugins: lazyPlugins(async () => {
		const [{ default: react }, { vitePreset }] = await Promise.all([
			import('@vitejs/plugin-react'),
			import('@pluxel/services/vite'),
		])
		return [react(), vitePreset({ entry, scripts: true })]
	}),
	pack: {
		entry: './src/app.ts',
		plugins: [pluxelApplication({ delivery: 'modules' })],
		copy: [
			{
				from: './web/dist',
				to: 'dist',
				rename: 'public',
			},
		],
	},
	run: {
		tasks: pluxelHostTasks({ web: true }),
	},
})
