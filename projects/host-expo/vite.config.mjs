import { pluginPackage } from '@pluxel/rolldown/config'

export default {
	pack: {
		entry: { index: 'src/index.ts' },
		tsconfig: './tsconfig.plugin.json',
		platform: 'neutral',
		target: 'es2022',
		fixedExtension: false,
		dts: true,
		plugins: [pluginPackage()],
	},
}
