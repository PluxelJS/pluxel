import { describe, expect, it } from 'vitest'
import { parseSource } from '../../src/compiler/ast.ts'
import { applicationModules } from '../../src/vite/application.ts'

const APP_ID = '/workspace/src/app.js'

function runSplit(code: string) {
	const plugin = applicationModules(() => APP_ID)
	const transform = plugin.transform as (
		this: {
			getModuleInfo(id: string): { meta: Record<string, unknown> }
			error(message: string): never
		},
		code: string,
		id: string,
	) => { code?: string; meta?: Record<string, unknown> } | undefined
	const metas = new Map<string, Record<string, unknown>>()
	const context = {
		getModuleInfo: (id: string) => ({ meta: metas.get(id) ?? {} }),
		error(message: string): never {
			throw new Error(message)
		},
	}
	const entry = transform.call(context, code, APP_ID)
	if (entry?.meta) metas.set(APP_ID, entry.meta)
	const prepared = entry?.meta?.pluxelAssembly
	if (!prepared) return { split: false as const, entry }
	const assembly = transform.call(context, code, `${APP_ID}?pluxel-assembly`)
	expect(parseSource(entry!.code!, `${APP_ID}.entry.mjs`).error).toBeUndefined()
	expect(parseSource(assembly!.code!, `${APP_ID}.assembly.mjs`).error).toBeUndefined()
	return { split: true as const, entryCode: entry!.code!, assemblyCode: assembly!.code! }
}

describe('applicationModules (splitApplication)', () => {
	it('keeps mixed imports intact and detaches independent declarations in catalog order', () => {
		const code = `
import { plugin, defineApplication } from '@pluxel/host'
import { Cache, CacheBackend, CachePlugin, MemoryCacheBackendPlugin } from '@pluxel/plugin-cache'
import defaultExport, { Helper as H, MyPlugin as P } from './local-plugin.js'
import onlyDefault, { SoloPlugin } from './solo-plugin.js'
import { PurePlugin } from './pure-plugin.js'

export const meta = { defaultExport, H, onlyDefault }

export default defineApplication(async (startup) => ({
	name: 'mixed-app',
	plugins: [
		plugin(CachePlugin, { autoStart: true }),
		plugin(MemoryCacheBackendPlugin),
		plugin(P),
		plugin(SoloPlugin),
		plugin(PurePlugin),
	],
	policy: {
		providerDefaults: [
			{ token: Cache.definitionAddress(), provider: CachePlugin.nodeAddress() },
			{ token: CacheBackend.definitionAddress(), provider: MemoryCacheBackendPlugin.fork('primary') },
		],
	},
}))
`
		const result = runSplit(code)
		expect(result.split).toBe(true)
		if (!result.split) return
		expect(result.assemblyCode).toContain(
			"import { Cache, CacheBackend, CachePlugin, MemoryCacheBackendPlugin } from '@pluxel/plugin-cache'",
		)
		expect(result.assemblyCode).toContain(
			"import defaultExport, { Helper as H, MyPlugin as P } from './local-plugin.js'",
		)
		expect(result.assemblyCode).toContain(
			"import onlyDefault, { SoloPlugin } from './solo-plugin.js'",
		)
		expect(result.assemblyCode).not.toContain("'./pure-plugin.js'")
		expect(result.assemblyCode).toContain('async ([,,,,PurePlugin],startup) =>')
		expect(result.entryCode).toContain(
			'export default __pluxelBind(__pluxelAssembly, [CachePlugin,MemoryCacheBackendPlugin,P,SoloPlugin,PurePlugin])',
		)
	})

	it('keeps partial HMR stripping when registered plugins appear in whitelisted pure-identity slots', () => {
		const code = `
import { plugin, defineApplication } from '@pluxel/host'
import { Provider } from './provider.js'
import { Consumer } from './consumer.js'
import { VaultOwner } from './vault-owner.js'
import { External } from './external.js'

export default defineApplication(() => ({
	plugins: [
		plugin(Provider),
		plugin(Consumer, {
			dependencyOverrides: [
				{ token: Provider.definitionAddress(), provider: Provider },
				{ token: Provider, provider: Provider.fork('east') },
			],
			forks: {
				west: {
					dependencyOverrides: [
						{ token: Provider, provider: Provider.nodeAddress() },
					],
				},
			},
		}),
		plugin(VaultOwner),
		plugin(External),
	],
	policy: {
		providerDefaults: [
			{ token: Provider, provider: Provider },
		],
	},
	externalPlugins: [
		{
			definition: External.definitionAddress(),
			dependencyOverrides: [{ token: Provider, provider: Provider.fork('north') }],
			forks: {
				south: {
					dependencyOverrides: [{ token: Provider, provider: Provider }],
				},
			},
		},
	],
	vaultInventory: [
		{ owner: VaultOwner, kv: true },
		{ owner: VaultOwner.fork('primary'), blobs: true },
	],
}))
`
		const result = runSplit(code)
		expect(result.split).toBe(true)
		if (!result.split) return
		expect(result.assemblyCode).not.toContain("'./provider.js'")
		expect(result.assemblyCode).not.toContain("'./consumer.js'")
		expect(result.assemblyCode).not.toContain("'./vault-owner.js'")
		expect(result.assemblyCode).not.toContain("'./external.js'")
		expect(result.assemblyCode).toContain('([Provider,Consumer,VaultOwner,External]) =>')
	})

	it('retains an imported constructor used outside whitelisted slots alongside detached catalog slots', () => {
		const result = runSplit(`
import { plugin, defineApplication } from '@pluxel/host'
import { Left } from './left.js'
import { Captured as C } from './captured.js'
import { Right } from './right.js'
export default defineApplication(() => {
	const address = C.nodeAddress()
	return {
		plugins: [plugin(Left), plugin(C), plugin(Right)],
		prepare() { use(address) },
	}
})
`)
		expect(result.split).toBe(true)
		if (!result.split) return
		expect(result.assemblyCode).toContain("import { Captured as C } from './captured.js'")
		expect(result.assemblyCode).toContain('([Left,,Right]) =>')
		expect(result.entryCode).toContain('__pluxelBind(__pluxelAssembly, [Left,C,Right])')
	})

	it('keeps same-module import and local re-export edges when a separate plugin can detach', () => {
		const result = runSplit(`
import { plugin, defineApplication } from '@pluxel/host'
import { Shared, Other } from './shared.js'
import { Pure } from './pure.js'
import './pure.js'
export { Shared as Exported }
export default defineApplication(() => ({
	plugins: [plugin(Shared), plugin(Other), plugin(Pure)],
}))
`)
		expect(result.split).toBe(true)
		if (!result.split) return
		expect(result.assemblyCode).toContain("import { Shared, Other } from './shared.js'")
		expect(result.assemblyCode).toContain('export { Shared as Exported }')
		expect(result.assemblyCode).toContain("import './pure.js'")
		expect(result.assemblyCode).toContain('([,,Pure]) =>')
	})

	it.each([
		[
			're-exporting directly from the selected module',
			`
import { plugin, defineApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export { MyPlugin as Local } from './my-plugin.js'
export default defineApplication(() => ({ plugins: [plugin(MyPlugin)] }))
`,
		],
		[
			'reading a node address inside a retained callback',
			`
import { plugin, defineApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineApplication(() => ({
	plugins: [plugin(MyPlugin)],
	prepare() { observe(MyPlugin.nodeAddress()) },
}))
`,
		],
		[
			'precomputing a fork target before returning',
			`
import { plugin, defineApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineApplication(() => {
	const east = MyPlugin.fork('east')
	return { plugins: [plugin(MyPlugin)], vaultInventory: [{ owner: east }] }
})
`,
		],
		[
			'passing plugin constructor as a value',
			`
import { plugin, defineApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineApplication(() => ({
	plugins: [plugin(MyPlugin)],
	services: [register(MyPlugin)],
}))
`,
		],
		[
			'using a getter inside a whitelisted slot',
			`
import { plugin, defineApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineApplication(() => ({
	plugins: [plugin(MyPlugin)],
	vaultInventory: [{ get owner() { return MyPlugin } }],
}))
`,
		],
		[
			'reading arbitrary static property on plugin',
			`
import { plugin, defineApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineApplication(() => ({
	plugins: [plugin(MyPlugin)],
	name: MyPlugin.name,
}))
`,
		],
		[
			'calling non-address static method on plugin in a whitelisted slot',
			`
import { plugin, defineApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineApplication(() => ({
	plugins: [plugin(MyPlugin)],
	vaultInventory: [{ owner: MyPlugin.custom() }],
}))
`,
		],
		[
			'spreading arguments into fork(...args) in a whitelisted slot',
			`
import { plugin, defineApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineApplication(() => ({
	plugins: [plugin(MyPlugin)],
	vaultInventory: [{ owner: MyPlugin.fork(...forks) }],
}))
`,
		],
		[
			'calling nodeAddress() outside factory at module top level',
			`
import { plugin, defineApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
const addr = MyPlugin.nodeAddress()
export default defineApplication(() => ({
	plugins: [plugin(MyPlugin)],
	prepare() { return addr },
}))
`,
		],
		[
			'calling nodeAddress() in factory parameter default',
			`
import { plugin, defineApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineApplication((startup = MyPlugin.nodeAddress()) => ({
	plugins: [plugin(MyPlugin)],
}))
`,
		],
		[
			'shadowing plugin identifier inside factory',
			`
import { plugin, defineApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineApplication(() => {
	const fn = (MyPlugin) => MyPlugin.definitionAddress()
	return { plugins: [plugin(MyPlugin)], prepare() { return fn(other) } }
})
`,
		],
		[
			'optional chaining on nodeAddress() in a whitelisted slot',
			`
import { plugin, defineApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineApplication(() => ({
	plugins: [plugin(MyPlugin)],
	vaultInventory: [{ owner: MyPlugin?.nodeAddress() }],
}))
`,
		],
		[
			'default-imported plugin constructor',
			`
import { plugin, defineApplication } from '@pluxel/host'
import MyPlugin from './my-plugin.js'
export default defineApplication(() => ({
	plugins: [plugin(MyPlugin)],
}))
`,
		],
	])('falls back safely when %s', (_label, code) => {
		expect(runSplit(code).split).toBe(false)
	})
})
