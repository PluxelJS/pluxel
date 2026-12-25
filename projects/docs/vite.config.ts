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

const MINIMAL_PLAYGROUND_DOM_LIB = `interface Blob {
  readonly size: number;
  readonly type: string;
  arrayBuffer(): Promise<ArrayBuffer>;
  slice(start?: number, end?: number, contentType?: string): Blob;
  text(): Promise<string>;
}
interface File extends Blob {
  readonly lastModified: number;
  readonly name: string;
}
interface URL {
  href: string;
  readonly origin: string;
  protocol: string;
  hostname: string;
  port: string;
  pathname: string;
  search: string;
  hash: string;
  toString(): string;
}
`

const EMPTY_PLAYGROUND_LIBS = new Set([
	'lib.dom.iterable.d.ts',
	'lib.dom.asynciterable.d.ts',
	'lib.webworker.importscripts.d.ts',
	'lib.scripthost.d.ts',
])

const DROPPED_PLAYGROUND_LIB_PREFIXES = ['lib.dom.', 'lib.webworker.']

function shouldKeepPlaygroundLib(name: string): boolean {
	if (name === 'lib.dom.d.ts' || EMPTY_PLAYGROUND_LIBS.has(name)) return true
	return !DROPPED_PLAYGROUND_LIB_PREFIXES.some((prefix) => name.startsWith(prefix))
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
		load(id) {
			if (!id.includes('/modern-monaco/dist/lsp/typescript/libs.mjs')) return undefined
			const libsModule = require(id) as { default: Record<string, string> }
			const trimmed: Record<string, string> = {}
			for (const [name, content] of Object.entries(libsModule.default)) {
				if (!shouldKeepPlaygroundLib(name)) continue
				if (name === 'lib.dom.d.ts') {
					trimmed[name] = MINIMAL_PLAYGROUND_DOM_LIB
				} else if (EMPTY_PLAYGROUND_LIBS.has(name)) {
					trimmed[name] = ''
				} else {
					trimmed[name] = content
				}
			}
			return `export default ${JSON.stringify(trimmed)};`
		},
		transform(code, id) {
			if (id.includes('/modern-monaco/dist/lsp/typescript/setup.mjs')) {
				const workerFactory = /function createWebWorker\(\) \{[\s\S]*?\n\}\nfunction getWorker/
				if (!workerFactory.test(code)) {
					throw new Error('Modern Monaco TypeScript worker factory was not found')
				}
				const setupExports = /export \{\s*loadImportMap,\s*setup\s*\};/
				if (!setupExports.test(code)) {
					throw new Error('Modern Monaco TypeScript setup exports were not found')
				}

				return code
					.replace(
						workerFactory,
						`function createWebWorker() {
  return new Worker(new URL("./worker.mjs", import.meta.url), {
    type: "module",
    name: "typescript-worker"
  });
}
function getWorker`,
					)
					.replace(
						setupExports,
						`async function transpileTypeScript(source) {
  if (!worker) return undefined;
  const activeWorker = await worker;
  const proxy = await activeWorker.getProxy();
  return proxy.transpileModule(source);
}
export {
  loadImportMap,
  setup,
  transpileTypeScript
};`,
					)
			}

			if (id.includes('/modern-monaco/dist/lsp/typescript/worker.mjs')) {
				const marker = '  async updateCompilerOptions(options) {'
				if (!code.includes(marker)) {
					throw new Error(
						'Modern Monaco TypeScript worker updateCompilerOptions method was not found',
					)
				}
				return code.replace(
					marker,
					`  async transpileModule(source) {
    return ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;
  }
${marker}`,
				)
			}

			return undefined
		},
	}
}

export default defineConfig({
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'node scripts/run-fumapress.mjs build',
				dependsOn: ['prepare:docs'],
				cache: {
					input: [
						{ auto: false },
						'src/**',
						'public/**',
						'content/**',
						'.cache/playground-types/**',
						'.cache/typst-example/**',
						'scripts/example-theme-variants.ts',
						'scripts/run-fumapress.mjs',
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
						{ pattern: 'packages/valibot-form/tsconfig*.json', base: 'workspace' },
						{ pattern: 'pnpm-lock.yaml', base: 'workspace' },
					],
					output: ['.cache/playground-types/**'],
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
				command: 'node scripts/run-fumapress.mjs dev',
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
			press({ components: './src/components/mdx' }),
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
