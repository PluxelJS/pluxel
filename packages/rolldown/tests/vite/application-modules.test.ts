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
		plugin(MemoryCacheBackendPlugin),
		plugin(P),
		plugin(SoloPlugin),
		plugin(PurePlugin),
	],
	policy: {
		providerDefaults: [
			{ token: Cache.address(), provider: CachePlugin.nodeAddress() },
			{ token: CacheBackend.address(), provider: MemoryCacheBackendPlugin.nodeAddress('primary') },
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

	it('retains an imported constructor used outside its selector alongside detached catalog slots', () => {
		const result = runSplit(`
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
`)
		expect(result.split).toBe(true)
		if (!result.split) return
		expect(result.assemblyCode).toContain("import { Captured as C } from './captured.js'")
		expect(result.assemblyCode).toContain('([Left,,Right]) =>')
		expect(result.entryCode).toContain('__pluxelBind(__pluxelAssembly, [Left,C,Right])')
	})

	it('keeps same-module import and local re-export edges when a separate plugin can detach', () => {
		const result = runSplit(`
import { plugin, defineHostApplication } from '@pluxel/host'
import { Shared, Other } from './shared.js'
import { Pure } from './pure.js'
import './pure.js'
export { Shared as Exported }
export default defineHostApplication(() => ({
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
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export { MyPlugin as Local } from './my-plugin.js'
export default defineHostApplication(() => ({ plugins: [plugin(MyPlugin)] }))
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
			'precomputing a node address before returning a callback',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => {
	const address = MyPlugin.nodeAddress('blue')
	return { plugins: [plugin(MyPlugin)], prepare() { observe(address) } }
})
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
			'calling non-address static method on plugin',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => ({
	plugins: [plugin(MyPlugin)],
	name: MyPlugin.custom(),
}))
`,
		],
		[
			'referencing address method without calling it',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => ({
	plugins: [plugin(MyPlugin)],
	prepare() { return MyPlugin.address },
}))
`,
		],
		[
			'passing arguments to address()',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => ({
	plugins: [plugin(MyPlugin)],
	prepare() { return MyPlugin.address('unexpected') },
}))
`,
		],
		[
			'spreading arguments into nodeAddress(...args)',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => ({
	plugins: [plugin(MyPlugin)],
	prepare() { return MyPlugin.nodeAddress(...forks) },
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
	const fn = (MyPlugin) => MyPlugin.address()
	return { plugins: [plugin(MyPlugin)], prepare() { return fn(other) } }
})
`,
		],
		[
			'optional chaining on nodeAddress()',
			`
import { plugin, defineHostApplication } from '@pluxel/host'
import { MyPlugin } from './my-plugin.js'
export default defineHostApplication(() => ({
	plugins: [plugin(MyPlugin)],
	prepare() { return MyPlugin?.nodeAddress() },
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
		expect(runSplit(code).split).toBe(false)
	})
})
