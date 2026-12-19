import { defineConfig, mergeCatalogRules } from './vendor/pncat/src/index'

const BUILD_PACKAGES: (string | RegExp)[] = [
	'@wxt-dev/auto-icons',
	'@wxt-dev/module-react',
	'vite-plus',
	'wxt',
]
const FRONTEND_PACKAGES: (string | RegExp)[] = [
	/^@mantine\//,
	/^@dnd-kit\//,
	'@tanstack/query-core',
	'@tanstack/react-form',
	'@tanstack/react-router',
	'@tanstack/react-virtual',
]
const VALIDATION_PACKAGES: (string | RegExp)[] = ['valibot']
const NODE_RUNTIME_PACKAGES: (string | RegExp)[] = ['chokidar', 'pathe']

export default defineConfig({
	// pnpm supports parent>child overrides, but catalog specifiers cannot resolve that selector.
	exclude: ['@esbuild-kit/core-utils>esbuild', 'tegami'],
	catalogRules: mergeCatalogRules([
		{
			name: 'build',
			match: BUILD_PACKAGES,
		},
		{
			name: 'frontend',
			match: FRONTEND_PACKAGES,
		},
		{
			name: 'validation',
			match: VALIDATION_PACKAGES,
			priority: 34,
		},
		{
			name: 'node',
			match: NODE_RUNTIME_PACKAGES,
		},
	]),
})
