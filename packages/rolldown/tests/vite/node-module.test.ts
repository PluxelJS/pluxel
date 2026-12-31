import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, symlink, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createFixture } from 'fs-fixture'
import { describe, expect, it } from 'vitest'
import {
	analyzeNodeModuleSourceGraph,
	buildNodeModule,
	hashNodeModuleSources,
	resolveNodeModuleNativeResiduals,
} from '../../src/artifacts/node-module.ts'

// Native bridges use Node's require conditions, outside the test runner's module resolver.
async function resolveNativeResidualsInNode(entryPath: string, root: string) {
	const { stdout } = await promisify(execFile)(
		process.execPath,
		[
			'--import',
			import.meta.resolve('tsx'),
			'--input-type=module',
			'-e',
			`import { resolveNodeModuleNativeResiduals } from ${JSON.stringify(new URL('../../src/artifacts/node-module.ts', import.meta.url).href)};
process.stdout.write(JSON.stringify(await resolveNodeModuleNativeResiduals(${JSON.stringify(entryPath)}, ${JSON.stringify(root)})));`,
		],
		{ cwd: root, timeout: 10_000 },
	)
	return JSON.parse(stdout) as Awaited<ReturnType<typeof resolveNodeModuleNativeResiduals>>
}

function hash(analysis: Awaited<ReturnType<typeof analyzeNodeModuleSourceGraph>>) {
	const digest = createHash('sha256')
	hashNodeModuleSources(digest, analysis)
	return digest.digest('hex')
}

describe('buildNodeModule', () => {
	it('hashes and builds the same wrapped dynamic imports and CommonJS branches', async () => {
		await using fixture = await createFixture({
			'package.json': '{"type":"module"}',
			'tsconfig.json': JSON.stringify({
				compilerOptions: { baseUrl: '.', paths: { '@/*': ['./*'], dual: ['./a.ts'] } },
			}),
			'task.ts': `
import bridge from '@/bridge.cjs'
import value from 'dual'
export async function read() {
	return [value, ...bridge, (await import(('./a.ts'))).default, (await import('./b.ts' as const)).default]
}
`,
			'bridge.cjs': "module.exports = [require('dual'), require('./value.cjs')]",
			'value.cjs': 'module.exports = 1',
			'a.ts': 'export default 2',
			'b.ts': 'export default 3',
			'node_modules/dual/package.json': JSON.stringify({
				name: 'dual',
				type: 'module',
				exports: { import: './import.js', require: './require.cjs' },
			}),
			'node_modules/dual/import.js': 'export default "esm"',
			'node_modules/dual/require.cjs': 'module.exports = "commonjs"',
		})
		const root = fixture.path
		const entryPath = `${root}/task.ts`
		const analyze = () => analyzeNodeModuleSourceGraph(entryPath, root)
		const analysis = await analyze()
		expect(analysis.sourceFiles.map((file) => file.slice(root.length + 1))).toEqual([
			'a.ts',
			'b.ts',
			'bridge.cjs',
			'node_modules/dual/import.js',
			'node_modules/dual/require.cjs',
			'task.ts',
			'value.cjs',
		])
		await writeFile(`${root}/value.cjs`, 'module.exports = 9')
		expect(hash(await analyze())).not.toBe(hash(analysis))
		await writeFile(`${root}/a.ts`, 'export default 10')
		await writeFile(`${root}/b.ts`, 'export default 11')
		const outFile = `${root}/dist/task.mjs`
		await buildNodeModule({ root, entryPath, outFile, analysis })
		const output = await import(pathToFileURL(outFile).href)
		await expect(output.read()).resolves.toEqual(['esm', 'commonjs', 1, 2, 3])
	})

	it('uses the resolved TS sources for JS paths and typed CommonJS requests', async () => {
		await using fixture = await createFixture({
			'task.ts': `
import fromAlias = require('./alias.cjs')
import type Types = require('./types.cjs')
declare const require: (id: string) => unknown
import a from './a.js'
import b from './b.js'
export const values = [fromAlias, (require as any)('./value.cjs'), a, b]
`,
			'alias.cjs': 'module.exports = 1',
			'value.cjs': 'module.exports = 2',
			'a.ts': 'export default 3',
			'b.js': 'export default 4',
			'b.ts': 'export default 5',
			'types.cjs': 'module.exports = 6',
		})
		const root = fixture.path
		const entryPath = `${root}/task.ts`
		const analysis = await analyzeNodeModuleSourceGraph(entryPath, root)
		expect(analysis.sourceFiles.map((file) => file.slice(root.length + 1))).toEqual([
			'a.ts',
			'alias.cjs',
			'b.js',
			'task.ts',
			'value.cjs',
		])
		for (const file of ['alias.cjs', 'value.cjs', 'a.ts', 'b.js']) {
			await writeFile(`${root}/${file}`, 'throw new Error("read after analysis")')
		}
		const outFile = `${root}/dist/task.mjs`
		await buildNodeModule({ root, entryPath, outFile, analysis })
		const output = await import(pathToFileURL(outFile).href)
		expect(output.values).toEqual([1, 2, 3, 4])
	})

	it('hashes each resolution even when package conditions swap the same two files', async () => {
		const manifest = (esm: string, cjs: string) =>
			JSON.stringify({ name: 'dual', exports: { import: esm, require: cjs } })
		await using fixture = await createFixture({
			'task.ts': "import value from 'dual'; export const pair = [value, require('dual')]",
			'node_modules/dual/package.json': manifest('./one.cjs', './two.cjs'),
			'node_modules/dual/one.cjs': 'module.exports = 1',
			'node_modules/dual/two.cjs': 'module.exports = 2',
		})
		const root = fixture.path
		const entryPath = `${root}/task.ts`
		const previous = await analyzeNodeModuleSourceGraph(entryPath, root)
		await writeFile(`${root}/node_modules/dual/package.json`, manifest('./two.cjs', './one.cjs'))
		const current = await analyzeNodeModuleSourceGraph(entryPath, root)
		expect(current.sourceFiles).toEqual(previous.sourceFiles)
		expect(hash(current)).not.toBe(hash(previous))
		for (const analysis of [previous, current]) {
			const outFile = `${root}/dist/${hash(analysis)}.mjs`
			await buildNodeModule({ root, entryPath, outFile, analysis })
			const output = await import(pathToFileURL(outFile).href)
			expect(output.pair).toEqual(analysis === previous ? [1, 2] : [2, 1])
		}
	})

	it('refreshes resolved paths per analysis and builds the selected revision', async () => {
		await using fixture = await createFixture({
			'task.ts': "export { default as value } from './value.js'",
			'value.ts': 'export default 1',
		})
		const root = fixture.path
		const entryPath = `${root}/task.ts`
		const outFile = `${root}/dist/task.mjs`
		const previous = await analyzeNodeModuleSourceGraph(entryPath, root)
		expect(previous.sourceFiles).toContain(`${root}/value.ts`)
		await writeFile(`${root}/value.js`, 'export default 2')
		const analysis = await analyzeNodeModuleSourceGraph(entryPath, root)
		expect(analysis.sourceFiles).toEqual([entryPath, `${root}/value.js`])
		const previousOutput = `${root}/dist/previous.mjs`
		await buildNodeModule({ root, entryPath, outFile: previousOutput, analysis: previous })
		const original = await import(pathToFileURL(previousOutput).href)
		expect(original.value).toBe(1)
		await buildNodeModule({ root, entryPath, outFile, analysis })
		const output = await import(pathToFileURL(outFile).href)
		expect(output.value).toBe(2)
	})

	it('uses the physical entry and applies the same JSX fallback as the bundler', async () => {
		await using fixture = await createFixture({
			'lib/task.ts': "export { default as value } from './view.jsx'",
			'lib/view.tsx': 'export default 1',
		})
		const root = fixture.path
		await symlink(`${root}/lib`, `${root}/link`, 'junction')
		const entryPath = `${root}/link/task.ts`
		const analysis = await analyzeNodeModuleSourceGraph(entryPath, root)
		expect(analysis.sourceFiles).toEqual([`${root}/lib/task.ts`, `${root}/lib/view.tsx`])
		const outFile = `${root}/dist/task.mjs`
		await buildNodeModule({ root, entryPath, outFile, analysis })
		const output = await import(pathToFileURL(outFile).href)
		expect(output.value).toBe(1)
	})

	it('builds a loadable single-file Node ESM closure', async () => {
		await using fixture = await createFixture({
			'src/value.ts': 'export const value = 21\n',
			'src/task.ts':
				"import { value } from './value.ts'\nimport { basename } from 'node:path'\nexport const result = value * 2\nexport const file = basename('/a/b.txt')\n",
		})
		const outFile = `${fixture.path}/dist/task.mjs`
		await buildNodeModule({
			root: fixture.path,
			entryPath: `${fixture.path}/src/task.ts`,
			outFile,
		})
		const output = await readFile(outFile, 'utf8')
		expect(output).not.toContain('./value')
		const module = await import(`${pathToFileURL(outFile).href}?test=closure`)
		expect(module).toMatchObject({ result: 42, file: 'b.txt' })
	})

	it('uses the Node resolution and the analyzed bytes for the artifact', async () => {
		await using fixture = await createFixture({
			'package.json': '{"type":"module"}',
			'task.ts': `
import type { Context } from '@pluxel/core'
import { active } from 'worker-dep'
import values from './values.json'
export const value = [active, values.answer]
`,
			'values.json': '{"answer":42}',
			'node_modules/worker-dep/package.json': JSON.stringify({
				name: 'worker-dep',
				type: 'module',
				main: './node.js',
				browser: './browser.js',
			}),
			'node_modules/worker-dep/node.js': 'export const active = "initial node"',
			'node_modules/worker-dep/browser.js': 'export const active = "browser"',
		})
		const entryPath = `${fixture.path}/task.ts`
		const dependency = `${fixture.path}/node_modules/worker-dep/node.js`
		const analysis = await analyzeNodeModuleSourceGraph(entryPath, fixture.path)
		expect(analysis.sourceFiles).toEqual([dependency, entryPath, `${fixture.path}/values.json`])
		await writeFile(dependency, 'export const active = "new node"')
		const outFile = `${fixture.path}/dist/task.mjs`
		await buildNodeModule({ root: fixture.path, entryPath, outFile, analysis })
		const builtModule = await import(pathToFileURL(outFile).href)
		expect(builtModule.value).toEqual(['initial node', 42])
	})

	it('hashes and builds the JSX runtime selected by the author from the same snapshot', async () => {
		await using fixture = await createFixture({
			'package.json': '{"type":"module"}',
			'task.tsx': '/** @jsxImportSource custom */\nexport default <span>original</span>',
			'node_modules/custom/package.json': JSON.stringify({
				name: 'custom',
				type: 'module',
				exports: { './jsx-runtime': './runtime.js' },
			}),
			'node_modules/custom/runtime.js': 'export const jsx = (tag, props) => [tag, props.children]',
		})
		const root = fixture.path
		const entryPath = `${root}/task.tsx`
		const runtime = `${root}/node_modules/custom/runtime.js`
		const analysis = await analyzeNodeModuleSourceGraph(entryPath, root)
		expect(analysis.sourceFiles).toContain(runtime)
		await writeFile(runtime, 'export const jsx = () => "changed"')
		expect(hash(await analyzeNodeModuleSourceGraph(entryPath, root))).not.toBe(hash(analysis))
		const outFile = `${root}/dist/task.mjs`
		await buildNodeModule({ root, entryPath, outFile, analysis })
		const output = await import(pathToFileURL(outFile).href)
		expect(output.default).toEqual(['span', 'original'])
	})

	it('rejects runtime imports, browser styles, nested declarations and untracked build inputs', async () => {
		await using fixture = await createFixture({
			'runtime.tsx': "import { Context } from '@pluxel/core'\nexport default <span />",
			'runtime.ts': "import { Context } from '@pluxel/core'\nexport { Context }\n",
			'style.ts': "import './theme.css'\nexport const ok = true\n",
			'theme.css': 'body {}',
			'glob.ts': "export default import.meta.glob('./parts/*.ts', { eager: true })",
			'parts/a.ts': 'export default 1',
			'nested.ts':
				"export const nested = defineNodeModule({ moduleUrl: import.meta.url, entry: './other.ts' })\n",
			'nested-workbench.ts':
				'export const nested = workbench.define({ owner: ref, moduleUrl: import.meta.url, entries: {} })\n',
		})
		for (const [entry, message] of [
			['runtime.ts', 'value import'],
			['runtime.tsx', 'value import'],
			['style.ts', 'CSS and browser style assets'],
			['glob.ts', 'file outside source analysis'],
			['nested.ts', 'nested Pluxel declarations'],
			['nested-workbench.ts', 'nested Pluxel declarations'],
		] as const) {
			await expect(
				buildNodeModule({
					root: fixture.path,
					entryPath: `${fixture.path}/${entry}`,
					outFile: `${fixture.path}/dist/${entry}.mjs`,
				}),
			).rejects.toThrow(message)
		}
	})

	it('loads a directly declared native package through its owner boundary', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ private: true }),
			'plugin/package.json': JSON.stringify({ dependencies: { 'fake-native': '1.0.0' } }),
			'plugin/task.ts': "import native from 'fake-native'\nexport default () => native\n",
			'plugin/node_modules/fake-native/package.json': JSON.stringify({
				name: 'fake-native',
				version: '1.0.0',
				main: 'index.js',
				napi: { binaryName: 'fake' },
			}),
			'plugin/node_modules/fake-native/index.js': 'module.exports = 42\n',
		})
		const outFile = `${fixture.path}/dist/task.mjs`
		await buildNodeModule({
			root: fixture.path,
			entryPath: `${fixture.path}/plugin/task.ts`,
			outFile,
		})
		const output = await readFile(outFile, 'utf8')
		expect(output).not.toMatch(/from ["']fake-native["']/)
		expect(output).toContain('fake-native')
		const module = await import(`${pathToFileURL(outFile).href}?test=direct-native`)
		expect(module.default()).toBe(42)
	})

	it('allows a bundled dependency to own its directly declared native residual', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ dependencies: { wrapper: '1.0.0' } }),
			'task.ts': "import { value } from 'wrapper'\nexport default () => value\n",
			'node_modules/wrapper/package.json': JSON.stringify({
				name: 'wrapper',
				version: '1.0.0',
				type: 'module',
				main: 'index.js',
				exports: { '.': { '@pluxel/hmr': './source.ts', default: './index.js' } },
				dependencies: { 'fake-native': '1.0.0' },
			}),
			'node_modules/wrapper/source.ts':
				"import { value as nativeValue } from 'fake-native'\nexport const value = nativeValue\n",
			'node_modules/wrapper/index.js': 'export const value = 0\n',
			'node_modules/wrapper/node_modules/fake-native/package.json': JSON.stringify({
				name: 'fake-native',
				version: '1.0.0',
				main: 'index.js',
				napi: { binaryName: 'fake' },
			}),
			'node_modules/wrapper/node_modules/fake-native/index.js': 'module.exports = { value: 42 }\n',
		})
		const entryPath = `${fixture.path}/task.ts`
		const outFile = `${fixture.path}/dist/task.mjs`
		await buildNodeModule({ root: fixture.path, entryPath, outFile })

		const output = await readFile(outFile, 'utf8')
		expect(output).not.toMatch(/from ["']fake-native["']/)
		expect(output).toContain('fake-native')
		const module = await import(`${pathToFileURL(outFile).href}?test=nested-native`)
		expect(module.default()).toBe(42)
		await expect(resolveNodeModuleNativeResiduals(entryPath, fixture.path)).resolves.toEqual([
			expect.objectContaining({ name: 'fake-native' }),
		])
	})

	it('resolves every native owner from its physical package in an isolated install', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ dependencies: { facade: '1' } }),
			'task.ts': "export { value } from 'facade'\n",
			'node_modules/.store/a/node_modules/facade/package.json': JSON.stringify({
				name: 'facade',
				type: 'module',
				main: 'index.js',
				dependencies: { wrapper: '1' },
			}),
			'node_modules/.store/a/node_modules/facade/index.js': "export { value } from 'wrapper'\n",
			'node_modules/.store/b/node_modules/wrapper/package.json': JSON.stringify({
				name: 'wrapper',
				type: 'module',
				main: 'index.js',
				dependencies: { 'fake-native': '1' },
			}),
			'node_modules/.store/b/node_modules/wrapper/index.js':
				"import native from 'fake-native'\nexport const value = native\n",
			'node_modules/.store/b/node_modules/fake-native/package.json': JSON.stringify({
				name: 'fake-native',
				main: 'index.js',
				napi: { binaryName: 'fake' },
			}),
			'node_modules/.store/b/node_modules/fake-native/index.js': 'module.exports = 42\n',
		})
		const deps = fixture.path + '/node_modules'
		const outer = deps + '/.store/a/node_modules'
		const inner = deps + '/.store/b/node_modules'
		await symlink(outer + '/facade', deps + '/facade', 'junction')
		await symlink(inner + '/wrapper', outer + '/wrapper', 'junction')
		const entryPath = fixture.path + '/task.ts'
		const outFile = fixture.path + '/dist/task.mjs'
		await buildNodeModule({ root: fixture.path, entryPath, outFile })
		const built = await import(pathToFileURL(outFile).href)
		expect(built.value).toBe(42)
	})

	it('traces the require entry from the native bridge owner despite a source-directory shadow', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ dependencies: { 'fake-native': '1.0.0' } }),
			'src/task.ts': "import { value } from 'fake-native'\nexport default () => value\n",
			'src/node_modules/fake-native/package.json': JSON.stringify({
				name: 'fake-native',
				version: '2.0.0',
				type: 'module',
				exports: { '.': { import: './import.mjs', require: './require.cjs' } },
				napi: { binaryName: 'fake' },
			}),
			'src/node_modules/fake-native/import.mjs': 'export const value = 13\n',
			'src/node_modules/fake-native/require.cjs': 'exports.value = 13\n',
			'node_modules/fake-native/package.json': JSON.stringify({
				name: 'fake-native',
				version: '1.0.0',
				type: 'module',
				exports: { '.': { import: './import.mjs', require: './require.cjs' } },
				napi: { binaryName: 'fake' },
			}),
			'node_modules/fake-native/import.mjs': 'export const value = 0\n',
			'node_modules/fake-native/require.cjs': 'exports.value = 42\n',
		})
		const entryPath = `${fixture.path}/src/task.ts`
		await expect(resolveNativeResidualsInNode(entryPath, fixture.path)).resolves.toEqual([
			{
				name: 'fake-native',
				entryPath: `${fixture.path}/node_modules/fake-native/require.cjs`,
			},
		])
	}, 15_000)

	it('rejects a native package without an entry that the require bridge can load', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ dependencies: { 'fake-native': '1.0.0' } }),
			'task.ts': "import native from 'fake-native'\nexport default () => native\n",
			'node_modules/fake-native/package.json': JSON.stringify({
				name: 'fake-native',
				version: '1.0.0',
				type: 'module',
				exports: { '.': { import: './import.mjs' } },
				napi: { binaryName: 'fake' },
			}),
			'node_modules/fake-native/import.mjs': 'export default 0\n',
		})
		await expect(
			resolveNativeResidualsInNode(`${fixture.path}/task.ts`, fixture.path),
		).rejects.toThrow('native dependency fake-native cannot be required from')
	}, 15_000)

	it('rejects an imported native package that is not a direct dependency', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ dependencies: {} }),
			'task.ts': "import native from 'fake-native'\nexport default () => native\n",
			'node_modules/fake-native/package.json': JSON.stringify({
				name: 'fake-native',
				version: '1.0.0',
				main: 'index.js',
				napi: { binaryName: 'fake' },
			}),
			'node_modules/fake-native/index.js': 'module.exports = 42\n',
		})
		await expect(
			buildNodeModule({
				root: fixture.path,
				entryPath: `${fixture.path}/task.ts`,
				outFile: `${fixture.path}/dist/task.mjs`,
			}),
		).rejects.toThrow('must be declared directly')
	})

	it('rejects native import shapes that cannot preserve ESM namespace semantics', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ dependencies: { 'fake-native': '1.0.0' } }),
			'namespace.ts': "import * as native from 'fake-native'\nexport default native\n",
			'dynamic.ts': "export default () => import('fake-native')\n",
			'require.cts': "module.exports = require('fake-native')\n",
			'star.ts': "export * from 'fake-native'\n",
			'node_modules/fake-native/package.json': JSON.stringify({
				name: 'fake-native',
				version: '1.0.0',
				main: 'index.js',
				napi: { binaryName: 'fake' },
			}),
			'node_modules/fake-native/index.js': 'module.exports = { value: 42 }\n',
		})
		for (const [entry, message] of [
			['namespace.ts', 'namespace imports'],
			['dynamic.ts', 'dynamic imports'],
			['require.cts', 'requires a static ESM import'],
			['star.ts', 'export *'],
		] as const) {
			await expect(
				buildNodeModule({
					root: fixture.path,
					entryPath: `${fixture.path}/${entry}`,
					outFile: `${fixture.path}/dist/${entry}.mjs`,
				}),
			).rejects.toThrow(message)
		}
	})

	it('ignores static files in root/public and root/.env so single-file ESM output stays isolated', async () => {
		await using fixture = await createFixture({
			'package.json': '{"type":"module"}',
			'task.ts': 'export const value = 42\nexport const leaked = import.meta.env?.VITE_LEAK\n',
			'public/import/template.csv': 'a,b\n1,2\n',
			'.env': 'VITE_LEAK=from-root-env\n',
		})
		const outFile = `${fixture.path}/dist/task.mjs`
		await buildNodeModule({
			root: fixture.path,
			entryPath: `${fixture.path}/task.ts`,
			outFile,
		})
		const output = await import(pathToFileURL(outFile).href)
		expect(output.value).toBe(42)
		expect(output.leaked).toBeUndefined()
	})
})
