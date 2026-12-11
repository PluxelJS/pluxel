import { definePluxelPluginPack } from '@pluxel/rolldown'
import { defineConfig } from 'vite-plus/pack'

export default defineConfig(
	definePluxelPluginPack({
		entry: {
			index: 'src/{{pluginName}}.ts',
		},
	}),
)
