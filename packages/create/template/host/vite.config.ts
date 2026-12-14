import packConfig from './tsdown.config'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig, lazyPlugins } from 'vite-plus'
import { vitePreset } from '@pluxel/services/vite'
import { resolveHostEnv } from '@pluxel/host/environment'

const webRoot = fileURLToPath(new URL('./web', import.meta.url))
const webEntry = fileURLToPath(new URL('./web/index.html', import.meta.url))
const entry = fileURLToPath(new URL('./src/app.ts', import.meta.url))

import { PLUXEL_DEPENDENCY_BUILDS, pluxelTaskCache } from '@pluxel/rolldown/workspace/starter'

export default defineConfig(() => {
	const environment = resolveHostEnv({ ...process.env })
	return {
		pack: packConfig,
		run: {
			tasks: {
				'check-types': {
					command: 'tsc --noEmit --pretty false',
					dependsOn: PLUXEL_DEPENDENCY_BUILDS,
					cache: pluxelTaskCache(),
				},
				'compile-web': {
					command: 'vp build --config vite.config.ts',
					dependsOn: PLUXEL_DEPENDENCY_BUILDS,
					cache: pluxelTaskCache({ output: ['web/dist/**'] }),
				},
				'compile-server': {
					command: 'vp pack',
					dependsOn: ['compile-web'],
					cache: pluxelTaskCache({ output: ['dist/**', '!dist/pluxel-distribution.json'] }),
				},
				compile: {
					command: 'pluxel distribution create ./dist',
					dependsOn: ['compile-server'],
					cache: pluxelTaskCache({ output: ['dist/pluxel-distribution.json'] }),
				},
			},
		},

		root: webRoot,
		appType: 'spa',
		server: {
			host: environment.hostBind ?? '127.0.0.1',
			port: environment.hostPort,
			strictPort: environment.hostPort !== undefined,
		},
		build: {
			outDir: 'dist',
			emptyOutDir: true,
			manifest: true,
		},
		optimizeDeps: {
			entries: [webEntry],
		},
		plugins: lazyPlugins(() => [react(), vitePreset({ entry, scripts: true })]),
	}
})
