import { definePluxelPluginPack } from '@pluxel/rolldown'
import { defineConfig } from 'vite-plus/pack'

export default defineConfig(
	definePluxelPluginPack({
		entry: { index: 'src/index.ts' },
		platform: 'node',
		target: 'es2024',
		dts: false,
	}),
)
