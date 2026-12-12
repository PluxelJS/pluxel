import { defineConfig } from 'vite'
import { fileURLToPath } from 'node:url'
import { i18nVitePlugin } from '@pluxel/rolldown/internal/i18n'
import {
	createPluxelUiResolveConditions,
	createPluxelUiChunkGroups,
	PLUXEL_TABLER_ICONS_ESM_ENTRY_SPECIFIER,
	PLUXEL_UI_DEDUPE_PACKAGES,
	PLUXEL_UI_OPTIMIZE_DEPS_INCLUDE,
} from '@pluxel/rolldown/workspace/vite'
import react from '@vitejs/plugin-react'
import { tanstackRouter } from '@tanstack/router-plugin/vite'

const MANTINE_SASS_ENTRY = fileURLToPath(
	new URL('./src/styles/theme/_mantine.scss', import.meta.url),
).replaceAll('\\', '/')

export default defineConfig(({ mode }) => {
	const isDev = mode !== 'production'
	const resolveConditions = createPluxelUiResolveConditions(mode)

	return {
		root: import.meta.dirname,
		server: {
			proxy: {
				// Pluxel runtime internal API 走后端 3000，方便本地联调
				'/__pluxel/runtime': {
					target: 'http://localhost:3000',
					changeOrigin: true,
					rewriteWsOrigin: true,
					ws: true,
				},
			},
		},
		resolve: {
			conditions: resolveConditions,
			dedupe: [...PLUXEL_UI_DEDUPE_PACKAGES],
			alias: {
				// Avoid splitting each icon into a separate chunk.
				'@tabler/icons-react': PLUXEL_TABLER_ICONS_ESM_ENTRY_SPECIFIER,
			},
		},

		plugins: [
			i18nVitePlugin({ root: fileURLToPath(new URL('..', import.meta.url)) }),
			tanstackRouter({
				target: 'react',
				autoCodeSplitting: true,
				routesDirectory: fileURLToPath(new URL('./src/app/router/routes', import.meta.url)),
				generatedRouteTree: fileURLToPath(
					new URL('./src/app/router/routeTree.gen.ts', import.meta.url),
				),
			}),
			react(),
		],

		css: {
			postcss: import.meta.dirname,
			preprocessorOptions: {
				scss: {
					api: 'modern-compiler',
					additionalData: `@use "${MANTINE_SASS_ENTRY}" as mantine;`,
				},
			},
		},

		optimizeDeps: {
			include: [...PLUXEL_UI_OPTIMIZE_DEPS_INCLUDE],
		},

		build: {
			sourcemap: isDev,
			rolldownOptions: {
				output: {
					codeSplitting: {
						groups: [
							{
								name: 'i18n-messages',
								test: /^\0?virtual:paraglide\/[^/]+\/messages\//,
								priority: 100,
							},
							{
								name: 'plugin-graph-layout',
								test: /[\\/]node_modules[\\/]@dagrejs[\\/]/,
								priority: 100,
								entriesAware: true,
							},
							{
								name: 'yaml-editor',
								test: /[\\/]node_modules[\\/](?:@codemirror|@lezer|yaml)[\\/]/,
								priority: 100,
								entriesAware: true,
							},
							...createPluxelUiChunkGroups(),
						],
					},
				},
			},
		},
	}
})
