import { defineConfig } from 'vite-plus/pack'
import { pluxelApplication } from '@pluxel/rolldown'

export default defineConfig({
	entry: './src/app.ts',
	plugins: [pluxelApplication({ delivery: 'modules' })],
	copy: [
		{
			from: './web/dist',
			to: 'dist',
			rename: 'public',
		},
	],
})
