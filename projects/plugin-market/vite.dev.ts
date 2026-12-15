import { resolve } from 'node:path'
import { cloudflare } from '@cloudflare/vite-plugin'
import { pluxelVite } from '@pluxel/rolldown/vite'
import { defineConfig } from 'vite-plus'

const root = import.meta.dirname
export default defineConfig({
	root: resolve(root, 'web'),
	publicDir: false,
	environments: {
		client: {
			resolve: { conditions: ['@pluxel/hmr', 'module', 'browser', 'development|production'] },
		},
	},
	plugins: [
		cloudflare({
			persistState: { path: resolve(root, '.wrangler/state') },
			configPath: resolve(root, 'wrangler.jsonc'),
			config: { main: resolve(root, 'src/worker.ts') },
			viteEnvironment: { name: 'cloudflare' },
		}),
		pluxelVite({ root, environments: ['cloudflare'], target: 'cloudflare' }),
	],
})
