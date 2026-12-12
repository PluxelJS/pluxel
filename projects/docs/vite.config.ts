import { repositoryTasks } from '../../scripts/vite-tasks'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { defineConfig, lazyPlugins, type Plugin } from 'vite-plus'
import { exampleThemeVariants } from './scripts/example-theme-variants'

const require = createRequire(import.meta.url)

function examplePlugins(): Plugin[] {
	// Task discovery precedes compiler artifacts. Fumapress invokes this factory after
	// closing its config module runner, so use Node's ESM-capable loader here.
	const { pluxelVite } = require('@pluxel/rolldown/vite') as typeof import('@pluxel/rolldown/vite')
	return [
		exampleThemeVariants(),
		...pluxelVite({
			// FlexSearch and the Monaco language worker include guarded Node implementations.
			exclude: [
				'**/node_modules/flexsearch/dist/flexsearch.bundle.module.min.mjs',
				'**/node_modules/typescript/lib/typescript.js',
			],
		}),
	]
}

function bundleModernMonacoTypeScriptWorker(): Plugin {
	return {
		name: 'bundle-modern-monaco-typescript-worker',
		enforce: 'pre',
		resolveId(source, importer) {
			// Modern Monaco needs the classic JS Compiler API, which TS 7 does not expose.
			if (source === 'typescript' && importer?.includes('/modern-monaco/dist/lsp/typescript/')) {
				return this.resolve('typescript-legacy', fileURLToPath(import.meta.url))
			}
			return undefined
		},
		transform(code, id) {
			if (!id.includes('/modern-monaco/dist/lsp/typescript/setup.mjs')) return undefined

			const workerFactory = /function createWebWorker\(\) \{[\s\S]*?\n\}\nfunction getWorker/
			if (!workerFactory.test(code)) {
				throw new Error('Modern Monaco TypeScript worker factory was not found')
			}

			return code.replace(
				workerFactory,
				`function createWebWorker() {
  return new Worker(new URL("./worker.mjs", import.meta.url), {
    type: "module",
    name: "typescript-worker"
  });
}
function getWorker`,
			)
		},
	}
}

export default defineConfig({
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'cross-env DEBUG= DOCS_TWOSLASH_MODE=production fumapress build',
				dependsOn: ['prepare:docs'],
				cache: {
					input: [
						{ auto: false },
						'src/**',
						'public/**',
						'content/**',
						'.cache/typst-example/**',
						'scripts/example-theme-variants.ts',
						'package.json',
						'vite.config.ts',
						'source.config.ts',
						'press.config.tsx',
						'tsconfig.json',
						{ pattern: 'docs/**', base: 'workspace' },
						{
							pattern:
								'packages/{context,core,commands,host,rolldown,services,test,valibot-form}/dist/**',
							base: 'workspace',
						},
						{ pattern: 'packages/valibot-form/src/**', base: 'workspace' },
						{ pattern: 'plugins/package-manager/src/**', base: 'workspace' },
						{ pattern: 'plugins/package-manager/dist/**', base: 'workspace' },
						{ pattern: 'plugins/render/typst/dist/**', base: 'workspace' },
						{ pattern: 'plugins/render/takumi-markdown/dist/**', base: 'workspace' },
						{ pattern: 'pnpm-lock.yaml', base: 'workspace' },
					],
					output: ['dist/**', '.source/**', '.vercel/output/**'],
					env: ['VERCEL*', 'VITE_MARKET_URL', 'DOCS_TWOSLASH_MODE', 'DEBUG'],
				},
			},
			'check-types': {
				command: 'tsc --noEmit --pretty false',
				dependsOn: ['prepare:docs'],
			},
			'generate:playground-types': {
				command: 'node scripts/generate-playground-types.mjs',
				cache: {
					input: [
						{ auto: false },
						'scripts/generate-playground-types.mjs',
						'package.json',
						'tsconfig.json',
						{ pattern: 'packages/valibot-form/src/**', base: 'workspace' },
						{ pattern: 'packages/valibot-form/package.json', base: 'workspace' },
						{ pattern: 'pnpm-lock.yaml', base: 'workspace' },
					],
					output: ['public/playground-types.json', 'public/playground-types/**'],
				},
			},
			'generate:typst-preview': {
				command: 'node scripts/generate-typst-preview.mjs',
				cache: {
					input: [
						{ auto: false },
						'scripts/generate-typst-preview.mjs',
						'src/examples/typst/document.ts',
						'src/assets/fonts/LXGWWenKai-Regular.ttf',
						'package.json',
						{ pattern: 'pnpm-lock.yaml', base: 'workspace' },
					],
					output: ['.cache/typst-example/**'],
				},
			},
			'prepare:docs': {
				command: [],
				dependsOn: [
					'generate:playground-types',
					'generate:typst-preview',
					'@pluxel/core#compile',
					'@pluxel/host#compile',
					'@pluxel/rolldown#compile',
					'@pluxel/services#compile',
					// The docs server renders the public Marketplace package before hydration.
					'@pluxel/plugin-package-manager#compile',
					'@pluxel/plugin-takumi-markdown#compile',
					// Browser examples consume the source/parser WASM exports, without the native addon.
					'@pluxel/plugin-typst#compile-lib',
					'valibot-form#compile',
				],
				cache: false,
			},
			serve: {
				command: 'cross-env DEBUG= DOCS_TWOSLASH_MODE=development fumapress dev',
				dependsOn: ['prepare:docs'],
				cache: false,
			},
		}),
	},
	worker: {
		format: 'es',
		plugins: () => [bundleModernMonacoTypeScriptWorker(), ...examplePlugins()],
	},
	optimizeDeps: {
		exclude: ['lucide-react', 'modern-monaco/lsp/typescript/setup', '@pluxel/plugin-typst/wasm'],
		include: ['typescript-legacy'],
	},
	// Workspace editor peers must share the SSR renderer's React instance.
	ssr: { noExternal: [/^@tiptap\//] },
	plugins: lazyPlugins(async () => {
		const [{ default: press }, { fumadocsMdx }, { default: tailwindcss }] = await Promise.all([
			import('fumapress/vite'),
			import('fumadocs-mdx/vite'),
			import('@tailwindcss/vite'),
		])
		return [
			bundleModernMonacoTypeScriptWorker(),
			...examplePlugins(),
			press(),
			fumadocsMdx(),
			tailwindcss(),
		]
	}),
	// The canonical docs source lives outside this Vite root, so Rolldown needs
	// explicit framework resolution for virtual MDX modules from ../../docs.
	resolve: {
		dedupe: ['react', 'react-dom'],
		conditions: ['@pluxel/hmr', 'module', 'browser', 'development|production'],
	},
})
