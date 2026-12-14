import { definePluxelPluginPack } from '@pluxel/rolldown'

export default definePluxelPluginPack({
	tsconfig: './tsconfig.build.json',
	entry: {
		index: 'src/{{pluginName}}.ts',
	},
})
