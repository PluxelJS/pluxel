import { definePluxelPluginPack } from '@pluxel/rolldown'
import { defineConfig } from 'vite-plus/pack'

export default defineConfig(
	definePluxelPluginPack({
		tsconfig: './tsconfig.build.json',
		entry: {
			index: 'src/{{pluginName}}.ts',
		},
	}),
)
