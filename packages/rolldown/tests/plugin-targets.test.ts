import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { rolldown } from 'rolldown'
import { build } from 'vite'
import { expect, it } from 'vitest'
import { build as pack } from 'vite-plus/pack'
import { pluxelApplication } from '../src/index'
import { collectImportSpecifiers, readModuleImports } from '../src/compiler/imports'
import {
	analyzePluginTargets,
	createTargetAnalysisSession,
	readTargetImports,
} from '../src/targets/analysis'
import { targetResolvePlugin } from '../src/targets/resolve-plugin'
import { pluxelVite } from '../src/vite'
import { linkPublishedWorkspacePackages } from './_helpers/published-workspace'

const manifest = (value: Record<string, unknown>) => JSON.stringify({ type: 'module', ...value })

it('resolves require conditions through published dependencies and ignores shadowed require calls', async () => {
	await using fixture = await createDiskFixture({
		'package.json': manifest({ exports: { '.': './main.ts' }, dependencies: { bridge: '1' } }),
		'main.ts': "import 'bridge'",
		'node_modules/bridge/package.json': manifest({
			exports: './index.cjs',
			dependencies: { dual: '1' },
		}),
		'node_modules/bridge/index.cjs':
			"function local(require) { require('node:net') } module.exports = require('dual')",
		'node_modules/dual/package.json': manifest({
			exports: { import: './plain.js', require: './node.cjs' },
		}),
		'node_modules/dual/plain.js': 'export default 1',
		'node_modules/dual/node.cjs': "module.exports = require('node:fs')",
		'local.ts': "const require = (name: string) => name; require('node:url')",
		'local.js': "import require from 'other'; require('node:os')",
	})
	const result = analyzePluginTargets(join(fixture.path, 'package.json'))
	expect(result.compatibleTargets).toEqual(['node'])
	expect(result.witnesses.map(({ chain }) => chain)).toEqual([
		['main.ts', 'bridge', 'dual', 'node:fs'],
		['main.ts', 'bridge', 'dual', 'node:fs'],
	])
	expect(readTargetImports(join(fixture.path, 'local.ts'))).toEqual([])
	expect(readTargetImports(join(fixture.path, 'local.js'))).toEqual([
		{ specifier: 'other', dynamic: false },
	])
})

it('checks only the explicit Plugin companion graph of a framework source library', async () => {
	await using fixture = await createDiskFixture({
		'package.json': manifest({
			exports: {
				'./plugins': { '@pluxel/hmr': './plugins.ts', default: './dist/plugins.mjs' },
				'./node': { '@pluxel/source': './node.ts', default: './dist/node.mjs' },
			},
		}),
		'plugins.ts': 'export const plugin = 1',
		'node.ts': "export { readFileSync } from 'node:fs'",
	})
	const result = analyzePluginTargets(join(fixture.path, 'package.json'))
	expect(result.compatibleTargets).toEqual(['node', 'embedded', 'cloudflare'])
	expect(result.companionEntries?.size).toBe(1)
	await writeFile(join(fixture.path, 'plugins.ts'), "export * from './node'")
	const linked = analyzePluginTargets(join(fixture.path, 'package.json'))
	expect(linked.compatibleTargets).toEqual(['node'])
	expect(linked.witnesses[0]?.chain).toEqual(['plugins.ts', 'node.ts', 'node:fs'])
})

it('walks public source subpaths and only required, statically imported dependencies', async () => {
	await using fixture = await createDiskFixture({
		'package.json': manifest({
			exports: { '.': './main.ts', './child': './child.ts', './control': './control.js' },
			dependencies: { parent: '1', unused: '1', optional: '1', peer: '1' },
			optionalDependencies: { optional: '1' },
			peerDependencies: { peer: '1' },
		}),
		'main.ts':
			"import type {Stats} from 'node:fs'; import {type T} from 'node:events'; import '#i18n'; import '#i18n/messages';",
		'child.ts': "export {value} from 'parent'; import 'optional'; import 'peer';",
		'control.js': "import 'cloudflare:workers'",
		'node_modules/parent/package.json': manifest({
			exports: './index.js',
			dependencies: { grandchild: '1' },
		}),
		'node_modules/parent/index.js': "export {value} from 'grandchild'",
		'node_modules/grandchild/package.json': manifest({ exports: './index.cjs' }),
		'node_modules/grandchild/index.cjs': "require('net'); exports.value = 1",
	})
	const packageJson = join(fixture.path, 'package.json')
	const before = await readFile(packageJson, 'utf8')
	const result = analyzePluginTargets(packageJson)
	expect(result).toEqual({
		compatibleTargets: ['node'],
		witnesses: [
			{
				target: 'embedded',
				kind: 'node-builtin',
				chain: ['child.ts', 'parent', 'grandchild', 'net'],
			},
			{
				target: 'cloudflare',
				kind: 'node-builtin',
				chain: ['child.ts', 'parent', 'grandchild', 'net'],
			},
		],
	})
	await expect(readFile(packageJson, 'utf8')).resolves.toBe(before)
	await expect(readFile(join(fixture.path, '.pluxel/i18n/index.js'))).rejects.toMatchObject({
		code: 'ENOENT',
	})
})

it('finds a hard native conflict beyond an authored Node builtin warning and skips a separate worker graph', async () => {
	await using fixture = await createDiskFixture({
		'package.json': manifest({
			exports: { '.': './main.ts' },
			dependencies: { native: '1' },
			pluxel: { targets: ['node', 'cloudflare'] },
		}),
		'main.ts': `
import 'node:crypto'
import 'native'
import { defineNodeModule } from '@pluxel/services/node'
export const module = defineNodeModule({ moduleUrl: import.meta.url, entry: './worker.ts' })
`,
		'worker.ts': "import 'cloudflare:workers'",
		'node_modules/native/package.json': manifest({ exports: './index.js', napi: {} }),
		'node_modules/native/index.js': 'export {}',
	})
	const result = analyzePluginTargets(join(fixture.path, 'package.json'))
	expect(result.compatibleTargets).toEqual(['node'])
	expect(result.witnesses).toContainEqual({
		target: 'cloudflare',
		kind: 'native',
		chain: ['main.ts', 'native'],
	})
	expect(result.witnesses.some((item) => item.kind === 'cloudflare-builtin')).toBe(false)
})

it('keeps private conditional imports distinct even when package entry files are shared', async () => {
	await using fixture = await createDiskFixture({
		'package.json': manifest({ exports: { '.': './main.ts' }, dependencies: { library: '1' } }),
		'main.ts': "export {value} from 'library'",
		'node_modules/library/package.json': manifest({
			exports: './main.js',
			imports: { '#platform': { workerd: './edge.js', browser: './web.js', default: './node.js' } },
		}),
		'node_modules/library/main.js': "export {value} from '#platform'",
		'node_modules/library/edge.js': "import 'cloudflare:workers'; export const value = 1",
		'node_modules/library/web.js': 'export const value = 2',
		'node_modules/library/node.js': "import 'node:fs'; export const value = 3",
	})
	expect(analyzePluginTargets(join(fixture.path, 'package.json')).compatibleTargets).toEqual([
		'node',
		'embedded',
		'cloudflare',
	])
})

it('bounds traversal to three external package edges', async () => {
	const files = Object.fromEntries(
		['first', 'second', 'third', 'fourth'].flatMap((name, index, names) => [
			[
				`node_modules/${name}/package.json`,
				manifest({
					exports: './index.js',
					dependencies: names[index + 1] ? { [names[index + 1]!]: '1' } : {},
				}),
			],
			[
				`node_modules/${name}/index.js`,
				names[index + 1]
					? `import '${names[index + 1]}'; export default 1`
					: "import 'node:fs'; export default 1",
			],
		]),
	)
	await using fixture = await createDiskFixture({
		...files,
		'package.json': manifest({ exports: { '.': './app.ts' }, dependencies: { first: '1' } }),
		'app.ts': "import 'first'",
	})
	const packageJson = join(fixture.path, 'package.json')
	expect(analyzePluginTargets(packageJson).witnesses).toEqual([])
	await writeFile(
		join(fixture.path, 'node_modules/third/index.js'),
		"import 'node:fs'; export default 1",
	)
	expect(analyzePluginTargets(packageJson).compatibleTargets).toEqual(['node'])
})

it.each([
	['vite', 'cloudflare'],
	['vite', 'embedded'],
	['rolldown', 'cloudflare'],
] as const)('checks direct and transitive package targets in %s for %s', async (tool, target) => {
	await using fixture = await createDiskFixture({
		'package.json': manifest({ name: 'app' }),
		'main.js': "import {value} from 'node-only'; console.log(value)",
		'node_modules/wrapper/package.json': manifest({ name: 'wrapper', exports: './index.js' }),
		'node_modules/wrapper/index.js': "export {value} from 'node-only'",
		'node_modules/node-only/package.json': manifest({
			name: 'node-only',
			exports: './index.js',
			pluxel: { targets: ['node'] },
		}),
		'node_modules/node-only/index.js': 'export const value = 1',
	})
	const input = join(fixture.path, 'main.js')
	const packageJson = join(fixture.path, 'node_modules/node-only/package.json')
	const bundle = async () => {
		if (tool === 'vite') {
			return build({
				root: fixture.path,
				configFile: false,
				logLevel: 'silent',
				plugins: [pluxelVite({ environments: ['client'], target })],
				build: { write: false, rolldownOptions: { input } },
			})
		}
		const built = await rolldown({ input, plugins: [targetResolvePlugin(target)] })
		try {
			return await built.generate({})
		} finally {
			await built.close()
		}
	}
	const thrown = bundle()
	await expect(thrown).rejects.toThrow(`${target}: node-only declares pluxel.targets ["node"]`)
	await expect(thrown).rejects.toThrow(/main\.js → .*node-only\/index\.js/)
	await writeFile(input, "import {value} from 'wrapper'; console.log(value)")
	await expect(bundle()).rejects.toThrow(/main\.js → .*wrapper\/index\.js → .*node-only\/index\.js/)
	await writeFile(
		packageJson,
		manifest({ name: 'node-only', exports: './index.js', pluxel: { targets: [] } }),
	)
	await expect(bundle()).rejects.toThrow(/pluxel\.targets must be a non-empty array/)
	await writeFile(packageJson, manifest({ name: 'node-only', exports: './index.js' }))
	await expect(bundle()).resolves.toBeDefined()
})

it.each(['standalone', 'modules'] as const)(
	'checks the reachable package graph in Node %s delivery',
	async (delivery) => {
		await using fixture = await createDiskFixture({
			'package.json': manifest({ name: 'node-app' }),
			'app.ts': `
import { defineHostApplication } from '@pluxel/host'
import 'wrapper'
export default defineHostApplication(() => ({ name: 'node-target', plugins: [] }))
`,
			'node_modules/wrapper/package.json': manifest({ name: 'wrapper', exports: './entry.js' }),
			'node_modules/wrapper/entry.js': "export { message } from 'edge-only'",
			'node_modules/edge-only/package.json': manifest({
				name: 'edge-only',
				exports: './entry.js',
				pluxel: { targets: ['cloudflare'] },
			}),
			'node_modules/edge-only/entry.js': "export const message = 'worker'",
		})
		await linkPublishedWorkspacePackages(fixture.path, ['core', 'host'])
		await expect(
			pack({
				cwd: fixture.path,
				entry: 'app.ts',
				report: false,
				logLevel: 'silent',
				config: false,
				plugins: [pluxelApplication({ delivery, variant: 'headless' })],
			}),
		).rejects.toThrow(
			/node: edge-only declares pluxel\.targets \["cloudflare"\][\s\S]*app\.ts → .*wrapper\/entry\.js → .*edge-only\/entry\.js/,
		)
	},
	30_000,
)

it('shares external node_modules verdicts across packages in a TargetAnalysisSession without leaking root overrides', async () => {
	await using fixture = await createDiskFixture({
		'node_modules/shared-node-lib/package.json': manifest({
			name: 'shared-node-lib',
			exports: './index.js',
		}),
		'node_modules/shared-node-lib/index.js': "import 'node:fs'; export const ok = true",
		'plugins/a/package.json': manifest({
			name: 'plugin-a',
			exports: { '.': './src/index.ts' },
			dependencies: { 'shared-node-lib': '1.0.0' },
		}),
		'plugins/a/src/index.ts': "export { ok } from 'shared-node-lib'",
		'plugins/b/package.json': manifest({
			name: 'plugin-b',
			exports: { '.': './src/index.ts' },
			dependencies: { 'shared-node-lib': '1.0.0' },
		}),
		'plugins/b/src/index.ts': "export { ok } from 'shared-node-lib'",
	})
	const session = createTargetAnalysisSession()
	const first = analyzePluginTargets(join(fixture.path, 'plugins/a/package.json'), undefined, {
		session,
	})
	expect(first.compatibleTargets).toEqual(['node'])
	expect(session.externalVerdicts.size).toBeGreaterThan(0)
	const second = analyzePluginTargets(join(fixture.path, 'plugins/b/package.json'), undefined, {
		session,
	})
	expect(second.compatibleTargets).toEqual(['node'])
	expect(second.witnesses).toEqual(
		expect.arrayContaining([
			{
				target: 'embedded',
				kind: 'node-builtin',
				chain: ['src/index.ts', 'shared-node-lib', 'node:fs'],
			},
			{
				target: 'cloudflare',
				kind: 'node-builtin',
				chain: ['src/index.ts', 'shared-node-lib', 'node:fs'],
			},
		]),
	)
})

it('does not suppress sibling external dependency witnesses when an earlier nested dependency stops', async () => {
	await using fixture = await createDiskFixture({
		'package.json': manifest({
			name: 'plugin-sibling',
			exports: { '.': './src/index.ts' },
			dependencies: { wrapper: '1.0.0' },
		}),
		'src/index.ts': "import 'wrapper'",
		'node_modules/wrapper/package.json': manifest({
			name: 'wrapper',
			exports: './index.js',
			dependencies: { 'dep-native': '1.0.0', 'dep-cf': '1.0.0' },
		}),
		'node_modules/wrapper/index.js': "import 'dep-native'; import 'dep-cf'",
		'node_modules/dep-native/package.json': manifest({
			name: 'dep-native',
			exports: './index.js',
			napi: {},
		}),
		'node_modules/dep-native/index.js': 'export {}',
		'node_modules/dep-cf/package.json': manifest({
			name: 'dep-cf',
			exports: './index.js',
		}),
		'node_modules/dep-cf/index.js': "import 'cloudflare:workers'; export {}",
	})
	const session = createTargetAnalysisSession()
	const result = analyzePluginTargets(join(fixture.path, 'package.json'), undefined, { session })
	expect(result.compatibleTargets).toEqual([])
	expect(result.witnesses).toEqual(
		expect.arrayContaining([
			{ target: 'embedded', kind: 'native', chain: ['src/index.ts', 'wrapper', 'dep-native'] },
			{
				target: 'embedded',
				kind: 'cloudflare-builtin',
				chain: ['src/index.ts', 'wrapper', 'dep-cf', 'cloudflare:workers'],
			},
			{
				target: 'node',
				kind: 'cloudflare-builtin',
				chain: ['src/index.ts', 'wrapper', 'dep-cf', 'cloudflare:workers'],
			},
		]),
	)
})

it('readTargetImports handles re-exports, empty re-exports, dynamic imports, and CommonJS require accurately', async () => {
	await using fixture = await createDiskFixture({
		'esm.js': `
import { a } from './a.js'
export { a }
export { b } from './b.js'
export * from './c.js'
const required = true
void import('node:os')
void import(\`node:path\`)
void import(/* comment */ 'node:url')
void import("node:fs\\u002fpromises")
`,
		'empty-reexport.mjs': "export {} from 'node:fs'\n",
		'cjs.cjs': "const net = require('node:net'); module.exports = net\n",
		'template.cjs': 'require(`node:fs`); require(`node:${name}`)',
	})
	expect(readTargetImports(join(fixture.path, 'esm.js'))).toEqual([
		{ specifier: './a.js', dynamic: false },
		{ specifier: './b.js', dynamic: false },
		{ specifier: './c.js', dynamic: false },
		{ specifier: 'node:os', dynamic: true },
		{ specifier: 'node:path', dynamic: true },
		{ specifier: 'node:url', dynamic: true },
		{ specifier: 'node:fs/promises', dynamic: true },
	])
	expect(readTargetImports(join(fixture.path, 'empty-reexport.mjs'))).toEqual([
		{ specifier: 'node:fs', dynamic: false },
	])
	expect(readTargetImports(join(fixture.path, 'template.cjs'))).toEqual([
		{ specifier: 'node:fs', dynamic: false, require: true },
	])
	expect(readTargetImports(join(fixture.path, 'cjs.cjs'))).toEqual([
		{ specifier: 'node:net', dynamic: false, require: true },
	])
})

it('agrees with the AST on source order, re-exports and literal-only dynamic requests', async () => {
	const cases = {
		'static.js': `
export { a, b } from './first.js'
import { c } from './second.js'
export { c }
export * as ns from './first.js'
import './last.js'
require('node:fs')
`,
		'typed.ts': `
import type { A } from './a'
import { type B } from './b'
import { value, type C } from './c'
export { value }
export type { A }
export { type B as Other } from './b'
export { type C, value as v } from './c'
export type * from './types'
export * from './main'
import './side-effect'
`,
		'empty.ts': "export type /* comment */ {} from './types'; import type {} from './empty'",
		'empty.mjs': "export /* before */ { /* empty */ } /* after */ from 'node:os'",
		'comment.mjs': "export { // empty\r} from 'node:path'",
		'dynamic.js': `
void import('pkg/' + name + '/main')
void import("node:" + name + ".js")
void import(\`node:\${name}\`)
void import(\`pkg/\` + name + \`/subpath\`)
void import(/* webpackIgnore: true */ "node:fs\\u002fpromises")
void import(\`node:os\`)
void import('./' + (await import('./nested.js')).filename)
`,
	}
	await using fixture = await createDiskFixture(cases)
	for (const [name, code] of Object.entries(cases)) {
		const { parsed, imports } = readModuleImports(code, name)!
		expect(imports).toEqual(collectImportSpecifiers(parsed.program))
	}
	expect(readTargetImports(join(fixture.path, 'static.js'))).toContainEqual({
		specifier: 'node:fs',
		dynamic: false,
		require: true,
	})
	expect(readTargetImports(join(fixture.path, 'dynamic.js'))).toEqual([
		{ specifier: 'node:fs/promises', dynamic: true },
		{ specifier: 'node:os', dynamic: true },
		{ specifier: './nested.js', dynamic: true },
	])
})
