import { describe, expect, it, vi } from 'vitest'
import { parseSource } from '../../src/compiler/ast.ts'
import { applicationModules } from '../../src/vite/application.ts'

const APP_ID = '/workspace/src/app.js'

function runSplit(code: string, options: { loggerWarn?: (msg: string) => void } = {}) {
	const plugin = applicationModules(() => APP_ID)
	if (options.loggerWarn && typeof plugin.configResolved === 'function') {
		plugin.configResolved.call(
			{} as never,
			{
				logger: { warn: options.loggerWarn },
			} as never,
		)
	}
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
	if (!prepared) return { split: false as const, entry, plugin, transform, context }
	const assembly = transform.call(context, code, `${APP_ID}?pluxel-assembly`)
	expect(parseSource(entry!.code!, `${APP_ID}.entry.mjs`).error).toBeUndefined()
	expect(parseSource(assembly!.code!, `${APP_ID}.assembly.mjs`).error).toBeUndefined()
	return {
		split: true as const,
		entryCode: entry!.code!,
		assemblyCode: assembly!.code!,
		plugin,
		transform,
		context,
	}
}

describe('applicationModules (splitApplication)', () => {
	it('keeps mixed imports intact and detaches independent declarations in catalog order', () => {
		const code = `
import { plugin, defineHostApplication } from '@pluxel/host'
import { Cache, CacheBackend, CachePlugin, MemoryCacheBackendPlugin } from '@pluxel/plugin-cache'
import defaultExport, { Helper as H, MyPlugin as P } from './local-plugin.js'
import onlyDefault, { SoloPlugin } from './solo-plugin.js'
import { PurePlugin } from './pure-plugin.js'

export const meta = { defaultExport, H, onlyDefault }

export default defineHostApplication(async (startup) => ({
	name: 'mixed-app',
	plugins: [
		plugin(CachePlugin, { autoStart: true }),
		MemoryCacheBackendPlugin,
		P,
		SoloPlugin,
		PurePlugin,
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

	it('supports all 4 flat plugins forms, factory-local fork const aliases, and externalPlugins[].target', () => {
		const code = `
import { plugin, defineHostApplication } from '@pluxel/host'
import { Provider } from './provider.js'
import { Consumer } from './consumer.js'
import { VaultOwner } from './vault-owner.js'
import { External } from './external.js'

export default defineHostApplication(() => {
	const east = Provider.fork('east')
	return {
		plugins: [
			Provider,
			Provider.fork('west'),
			plugin(east, { config: { east: 'us-east-1' } }),
			plugin(Consumer, {
				dependencyOverrides: [
					{ token: Provider.definitionAddress(), provider: Provider },
					{ token: Provider, provider: east },
				],
			}),
			plugin(Consumer.fork('eu'), {
				dependencyOverrides: [
					{ token: Provider, provider: Provider.nodeAddress() },
				],
			}),
			VaultOwner,
			External,
		],
		policy: {
			providerDefaults: [
				{ token: Provider, provider: east },
			],
		},
		externalPlugins: [
			{
				target: External.nodeAddress(),
				dependencyOverrides: [{ token: Provider, provider: Provider.fork('north') }],
			},
			{
				target: External.fork('south'),
				dependencyOverrides: [{ token: Provider, provider: east.nodeAddress() }],
			},
		],
		vaultInventory: [
			{ owner: VaultOwner, kv: true },
			{ owner: VaultOwner.fork('primary'), blobs: true },
			{ owner: east, blobs: true },
		],
	}
})
`
		const result = runSplit(code)
		expect(result.split).toBe(true)
		if (!result.split) return
		expect(result.assemblyCode).not.toContain("'./provider.js'")
		expect(result.assemblyCode).not.toContain("'./consumer.js'")
		expect(result.assemblyCode).not.toContain("'./vault-owner.js'")
		expect(result.assemblyCode).not.toContain("'./external.js'")
		expect(result.assemblyCode).toContain('([Provider,Consumer,VaultOwner,External]) =>')
		expect(result.entryCode).toContain(
			'__pluxelBind(__pluxelAssembly, [Provider,Consumer,VaultOwner,External])',
		)
	})

	it('supports const app = defineHostApplication(...); export default app and portable defineApplication', () => {
		const hostCode = `
import { defineHostApplication } from '@pluxel/host'
import { Alpha } from './alpha.js'
export const title = 'demo'
const app = defineHostApplication(() => ({
	plugins: [Alpha, Alpha.fork('east')],
}))
export default app
`
		const hostResult = runSplit(hostCode)
		expect(hostResult.split).toBe(true)
		if (!hostResult.split) return
		expect(hostResult.assemblyCode).not.toContain("'./alpha.js'")
		expect(hostResult.assemblyCode).toContain('const app = defineHostApplication(([Alpha]) =>')
		expect(hostResult.assemblyCode).toContain('export default app')
		expect(hostResult.entryCode).not.toContain('const app =')
		expect(hostResult.entryCode).toContain('__pluxelBind(__pluxelAssembly, [Alpha])')

		const portableCode = `
import { defineApplication } from '@pluxel/host/application'
import { Alpha } from './alpha.js'
const app = defineApplication(() => ({
	plugins: [Alpha],
}))
export default app
`
		const portableResult = runSplit(portableCode)
		expect(portableResult.split).toBe(true)
		if (!portableResult.split) return
		expect(portableResult.assemblyCode).not.toContain("'./alpha.js'")
	})

	it('retains an imported constructor used outside whitelisted slots and emits a deduplicated dev warning', () => {
		const warnings: string[] = []
		const code = `
import { plugin, defineHostApplication } from '@pluxel/host'
import { Left } from './left.js'
import { Captured as C } from './captured.js'
import { Right } from './right.js'
export default defineHostApplication(() => {
	const address = C.nodeAddress()
	return {
		plugins: [plugin(Left), plugin(C), plugin(Right)],
		prepare() { use(address) },
	}
})
`
		const result = runSplit(code, { loggerWarn: (msg) => warnings.push(msg) })
		expect(result.split).toBe(true)
		if (!result.split) return
		expect(result.assemblyCode).toContain("import { Captured as C } from './captured.js'")
		expect(result.assemblyCode).toContain('([Left,,Right]) =>')
		expect(result.entryCode).toContain('__pluxelBind(__pluxelAssembly, [Left,C,Right])')
		expect(warnings).toHaveLength(1)
		expect(warnings[0]).toContain('C')
		expect(warnings[0]).toContain(`${APP_ID}:7:18`)
		expect(warnings[0]).toContain('definePluginRef')

		// Re-running transform on the same plugin instance deduplicates the warning for (file, C).
		result.transform.call(result.context, code, APP_ID)
		expect(warnings).toHaveLength(1)
	})

	it('falls back to console.warn when Vite logger is absent and warns even on total degradation', () => {
		using warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
		const result = runSplit(`
import { defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => ({
	plugins: [MyPlugin],
	services: [register(MyPlugin)],
}))
`)
		expect(result.split).toBe(false)
		expect(warnSpy).toHaveBeenCalledTimes(1)
		expect(warnSpy.mock.calls[0]?.[0]).toContain('MyPlugin')
		expect(warnSpy.mock.calls[0]?.[0]).toContain('definePluginRef')
	})

	it('keeps same-module import and local re-export edges when a separate plugin can detach', () => {
		const result = runSplit(
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { Shared, Other } from './shared.js'
import { Pure } from './pure.js'
import './pure.js'
export { Shared as Exported }
export default defineHostApplication(() => ({
	plugins: [plugin(Shared), plugin(Other), plugin(Pure)],
}))
`,
			{ loggerWarn: () => {} },
		)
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
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export { MyPlugin as Local } from './my-plugin.js'
export default defineHostApplication(() => ({ plugins: [plugin(MyPlugin)] }))
`,
		],
		[
			'named-exporting the default export const binding',
			`
import { defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export const app = defineHostApplication(() => ({ plugins: [MyPlugin] }))
export default app
`,
		],
		[
			'referencing the default export const binding outside export default',
			`
import { defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
const app = defineHostApplication(() => ({ plugins: [MyPlugin] }))
console.log(app)
export default app
`,
		],
		[
			'declaring a fork without its default node in plugins',
			`
import { defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => ({ plugins: [MyPlugin.fork('east')] }))
`,
		],
		[
			'duplicating a default node in plugins',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => ({ plugins: [MyPlugin, plugin(MyPlugin)] }))
`,
		],
		[
			'reading a node address inside a retained callback',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => ({
	plugins: [plugin(MyPlugin)],
	prepare() { observe(MyPlugin.nodeAddress()) },
}))
`,
		],
		[
			'escaping a factory-local fork const alias into a callback',
			`
import { defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => {
	const east = MyPlugin.fork('east')
	return { plugins: [MyPlugin, east], prepare() { use(east) } }
})
`,
		],
		[
			'declaring a fork alias at module top level',
			`
import { defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
const east = MyPlugin.fork('east')
export default defineHostApplication(() => ({
	plugins: [MyPlugin, east],
}))
`,
		],
		[
			'passing plugin constructor as a value',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => ({
	plugins: [plugin(MyPlugin)],
	services: [register(MyPlugin)],
}))
`,
		],
		[
			'using a getter inside a whitelisted slot',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => ({
	plugins: [plugin(MyPlugin)],
	vaultInventory: [{ get owner() { return MyPlugin } }],
}))
`,
		],
		[
			'reading arbitrary static property on plugin',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => ({
	plugins: [plugin(MyPlugin)],
	name: MyPlugin.name,
}))
`,
		],
		[
			'calling non-address static method on plugin in a whitelisted slot',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => ({
	plugins: [plugin(MyPlugin)],
	vaultInventory: [{ owner: MyPlugin.custom() }],
}))
`,
		],
		[
			'spreading arguments into fork(...args) in a whitelisted slot',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => ({
	plugins: [plugin(MyPlugin)],
	vaultInventory: [{ owner: MyPlugin.fork(...forks) }],
}))
`,
		],
		[
			'calling nodeAddress() outside factory at module top level',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
const addr = MyPlugin.nodeAddress()
export default defineHostApplication(() => ({
	plugins: [plugin(MyPlugin)],
	prepare() { return addr },
}))
`,
		],
		[
			'calling nodeAddress() in factory parameter default',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication((startup = MyPlugin.nodeAddress()) => ({
	plugins: [plugin(MyPlugin)],
}))
`,
		],
		[
			'shadowing plugin identifier inside factory',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => {
	const fn = (MyPlugin) => MyPlugin.definitionAddress()
	return { plugins: [plugin(MyPlugin)], prepare() { return fn(other) } }
})
`,
		],
		[
			'optional chaining on nodeAddress() in a whitelisted slot',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => ({
	plugins: [plugin(MyPlugin)],
	vaultInventory: [{ owner: MyPlugin?.nodeAddress() }],
}))
`,
		],
		[
			'default-imported plugin constructor',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import MyPlugin from './my-plugin.js'
export default defineHostApplication(() => ({
	plugins: [plugin(MyPlugin)],
}))
`,
		],
	])('falls back safely when %s', (_label, code) => {
		expect(runSplit(code, { loggerWarn: () => {} }).split).toBe(false)
	})
})
