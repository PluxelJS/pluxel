import { definePluxelPluginPack } from '@pluxel/rolldown'
import { defineConfig } from 'vite-plus/pack'

export default defineConfig(
	definePluxelPluginPack({
		entry: { index: 'src/index.ts' },
		platform: 'neutral',
		target: 'es2024',
		fixedExtension: false,
		dts: false,
	}),
)
