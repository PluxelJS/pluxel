import { execFile } from 'node:child_process'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { promisify } from 'node:util'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { describe, expect, it } from 'vitest'

const hostViteDistUrl = new URL('../dist/index.mjs', import.meta.url).href
const hostViteInternalDistUrl = new URL('../dist/internal.mjs', import.meta.url).href
const viteUrl = import.meta.resolve('vite')

async function linkPluxelPackages(root: string): Promise<void> {
	for (const [name, from] of [
		['@pluxel/core', '../../core'],
		['@pluxel/host', '../../host'],
	]) {
		const target = resolve(root, 'node_modules', name)
		await mkdir(dirname(target), { recursive: true })
		await symlink(resolve(import.meta.dirname, from), target, 'dir')
	}
}

function providerSource(version: number): string {
	return `
import { Plugin } from '@pluxel/core'
import { CacheToken } from './token.ts'

@Plugin({ provides: CacheToken })
export class CacheProvider extends CacheToken {
	static readonly forkable = true
	read(): string {
		return 'provider-v${version}'
	}
	protected override init() {
		const hooks = globalThis.__partialHmrMetrics
		const label = \`\${this.ctx.pluginInfo.nodeAddress.variant === 'fork' ? this.ctx.pluginInfo.nodeAddress.forkId : 'default'}:v${version}\`
		hooks.providerStarts.push(label)
		return () => {
			hooks.providerStops.push(label)
		}
	}
}
`
}

function consumerSource(): string {
	return `
import { BasePlugin, Plugin } from '@pluxel/core'
import { CacheToken } from './token.ts'

@Plugin()
export class CacheConsumer extends BasePlugin {
	constructor(private readonly cache: CacheToken) {
		super()
	}
	protected override init() {
		globalThis.__partialHmrMetrics.consumerReads.push(this.cache.read())
	}
}
`
}

function unrelatedSource(version: number): string {
	return `
import { BasePlugin, Plugin } from '@pluxel/core'

@Plugin()
export class UnrelatedPlugin extends BasePlugin {
	protected override init() {
		const hooks = globalThis.__partialHmrMetrics
		hooks.unrelatedStarts.push(${version})
		return () => {
			hooks.unrelatedStops.push(${version})
		}
	}
}
`
}

describe('partial HMR stripping for whitelisted pure-identity slots', () => {
	it('strips ?pluxel-assembly and performs partial HMR when Provider is used in whitelisted slots', async () => {
		await using fixture = await createDiskFixture({
			'package.json': JSON.stringify({ name: 'partial-hmr-fixture', type: 'module' }),
			'token.ts': `
import { BasePlugin } from '@pluxel/core'
export abstract class CacheToken extends BasePlugin {
	abstract read(): string
}
`,
			'provider.ts': providerSource(1),
			'consumer.ts': consumerSource(),
			'unrelated.ts': unrelatedSource(1),
			'app.ts': `
import { defineHostApplication, plugin } from '@pluxel/host'
import { CacheToken } from './token.ts'
import { CacheProvider } from './provider.ts'
import { CacheConsumer } from './consumer.ts'
import { UnrelatedPlugin } from './unrelated.ts'

globalThis.__partialHmrMetrics.assemblyLoads += 1

export default defineHostApplication((startup) => ({
	name: 'partial-hmr-app',
	document: 'session',
	plugins: [
		plugin(CacheProvider, { autoStart: true }),
		plugin(CacheProvider.fork('east'), { autoStart: true }),
		plugin(CacheConsumer, {
			autoStart: true,
			dependencyOverrides: [{ token: CacheToken, provider: CacheProvider }],
		}),
		plugin(UnrelatedPlugin, { autoStart: true }),
	],
	policy: {
		providerDefaults: [{ token: CacheToken, provider: CacheProvider }],
	},
	externalPlugins: [
		{
			target: {
				definition: {
					entry: { kind: 'source-entry', sourceSpace: 'app', path: 'external.ts' },
					exportName: 'ExternalPlugin',
				},
				variant: 'default',
			},
			autoStart: false,
			dependencyOverrides: [{ token: CacheToken, provider: CacheProvider.fork('east') }],
		},
	],
	vaultInventory: [{ owner: CacheProvider.fork('east'), kv: true }],
	prepare({ host }) {
		startup.bindings.onHostPrepared(host)
	},
}))
`,
		})
		await linkPluxelPackages(fixture.path)
		const driver = fixture.getPath('driver.mjs')
		await writeFile(
			driver,
			`
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from ${JSON.stringify(viteUrl)}
import { hostVite } from ${JSON.stringify(hostViteDistUrl)}
import { HOST_VITE_ENVIRONMENT } from ${JSON.stringify(hostViteInternalDistUrl)}

const root = ${JSON.stringify(fixture.path)}
const metrics = {
	assemblyLoads: 0,
	providerStarts: [],
	providerStops: [],
	consumerReads: [],
	unrelatedStarts: [],
	unrelatedStops: [],
}
globalThis.__partialHmrMetrics = metrics

const hosts = []
const updates = []
const waitForUpdates = async (count) => {
	const deadline = Date.now() + 10_000
	while (updates.length < count) {
		if (Date.now() > deadline) throw new Error(\`Timed out waiting for \${count} updates; got \${JSON.stringify(updates)}\`)
		await delay(15)
	}
}

const server = await createServer({
	root,
	configFile: false,
	logLevel: 'silent',
	server: { middlewareMode: true, watch: null },
	plugins: hostVite({
		entry: 'app.ts',
		bindings: {
			onHostPrepared(host) {
				hosts.push(host)
			},
		},
		onUpdateSettled(update) {
			updates.push(update)
		},
	}),
})

try {
	await waitForUpdates(1)
	assert.equal(updates[0].outcome, 'applied', JSON.stringify(updates[0]))
	assert.equal(updates[0].error, null)
	assert.equal(hosts.length, 1)
	assert.equal(metrics.assemblyLoads, 1)

	const graph = server.environments[HOST_VITE_ENVIRONMENT].moduleGraph
	const appFile = resolve(root, 'app.ts')
	const assemblyMod = graph.getModuleById(\`\${appFile}?pluxel-assembly\`)
	assert.ok(assemblyMod, 'Expected ?pluxel-assembly module to exist')
	const assemblyImports = [...(assemblyMod.importedModules ?? [])].map((mod) => mod.file)
	assert.ok(!assemblyImports.includes(resolve(root, 'provider.ts')))
	assert.ok(!assemblyImports.includes(resolve(root, 'consumer.ts')))
	assert.ok(!assemblyImports.includes(resolve(root, 'unrelated.ts')))

	const initialHost = hosts[0]
	assert.ok(initialHost.vaultInventory)
	const providerEntry = initialHost.catalog().entries.find((e) => e.address.exportName === 'CacheProvider')
	assert.equal(providerEntry?.provenance.execution?.update.kind, 'definition-hmr')
	assert.deepEqual([...metrics.providerStarts].sort(), ['default:v1', 'east:v1'])
	assert.deepEqual(metrics.consumerReads, ['provider-v1'])
	assert.deepEqual(metrics.unrelatedStarts, [1])
	assert.deepEqual(metrics.unrelatedStops, [])

	// Edit provider.ts: must reload ONLY CacheProvider (and dependent CacheConsumer), never the Host or UnrelatedPlugin.
	await delay(75)
	await writeFile(resolve(root, 'provider.ts'), ${JSON.stringify(providerSource(2))})
	await waitForUpdates(2)
	assert.equal(updates[1].outcome, 'applied', JSON.stringify(updates[1]))
	assert.equal(updates[1].error, null)
	assert.equal(hosts.length, 1)
	assert.equal(metrics.assemblyLoads, 1)
	assert.deepEqual([...metrics.providerStops].sort(), ['default:v1', 'east:v1'])
	assert.deepEqual([...metrics.providerStarts.slice(-2)].sort(), ['default:v2', 'east:v2'])
	assert.deepEqual(metrics.consumerReads, ['provider-v1', 'provider-v2'])
	assert.deepEqual(metrics.unrelatedStarts, [1])
	assert.deepEqual(metrics.unrelatedStops, [])
	console.log('PARTIAL_HMR_WHITELIST_OK')
} finally {
	await server.close()
}
`,
		)
		const result = await promisify(execFile)(process.execPath, [driver], {
			env: { ...process.env, NODE_ENV: 'development' },
			timeout: 25_000,
		})
		expect(result.stdout).toContain('PARTIAL_HMR_WHITELIST_OK')
	}, 30_000)

	it('strips ?pluxel-assembly and performs partial HMR when app.ts declares inline definePluginRef()', async () => {
		await using fixture = await createDiskFixture({
			'package.json': JSON.stringify({ name: 'partial-hmr-fixture', type: 'module' }),
			'token.ts': `
import { BasePlugin } from '@pluxel/core'
export abstract class CacheToken extends BasePlugin {
	abstract read(): string
}
`,
			'direct-token.ts': `
import { BasePlugin } from '@pluxel/core'
export abstract class DirectToken extends BasePlugin {
	abstract tag(): string
}
`,
			'external.ts': `
import { BasePlugin, Plugin } from '@pluxel/core'
@Plugin()
export class ExternalPlugin extends BasePlugin {}
`,
			'provider.ts': providerSource(1),
			'consumer.ts': consumerSource(),
			'unrelated.ts': unrelatedSource(1),
			'app.ts': `
import { definePluginRef } from '@pluxel/core'
import { defineHostApplication, plugin } from '@pluxel/host'
import type { CacheToken } from './token.ts'
import type { ExternalPlugin } from './external.ts'
import { CacheProvider } from './provider.ts'
import { CacheConsumer } from './consumer.ts'
import { UnrelatedPlugin } from './unrelated.ts'

const CacheTokenRef = definePluginRef<CacheToken>()
const ExternalRef = definePluginRef<ExternalPlugin>()

globalThis.__partialHmrMetrics.assemblyLoads += 1

export default defineHostApplication((startup) => ({
	name: 'partial-hmr-app',
	document: 'session',
	plugins: [
		plugin(CacheProvider, { autoStart: true }),
		plugin(CacheProvider.fork('east'), { autoStart: true }),
		plugin(CacheConsumer, {
			autoStart: true,
			dependencyOverrides: [{ token: CacheTokenRef, provider: CacheProvider }],
		}),
		plugin(UnrelatedPlugin, { autoStart: true }),
	],
	policy: {
		providerDefaults: [
			{ token: CacheTokenRef, provider: CacheProvider },
		],
	},
	externalPlugins: [
		{
			target: ExternalRef.nodeAddress(),
			autoStart: false,
			dependencyOverrides: [{ token: CacheTokenRef, provider: CacheProvider.fork('east') }],
		},
	],
	vaultInventory: [{ owner: CacheProvider.fork('east'), kv: true }],
	prepare({ host }) {
		startup.bindings.onHostPrepared(host)
	},
}))
`,
		})
		await linkPluxelPackages(fixture.path)
		const driver = fixture.getPath('driver.mjs')
		await writeFile(
			driver,
			`
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from ${JSON.stringify(viteUrl)}
import { hostVite } from ${JSON.stringify(hostViteDistUrl)}
import { HOST_VITE_ENVIRONMENT } from ${JSON.stringify(hostViteInternalDistUrl)}

const root = ${JSON.stringify(fixture.path)}
const metrics = {
	assemblyLoads: 0,
	providerStarts: [],
	providerStops: [],
	consumerReads: [],
	unrelatedStarts: [],
	unrelatedStops: [],
}
globalThis.__partialHmrMetrics = metrics

const hosts = []
const updates = []
const waitForUpdates = async (count) => {
	const deadline = Date.now() + 10_000
	while (updates.length < count) {
		if (Date.now() > deadline) throw new Error(\`Timed out waiting for \${count} updates; got \${JSON.stringify(updates)}\`)
		await delay(15)
	}
}

const server = await createServer({
	root,
	configFile: false,
	logLevel: 'silent',
	server: { middlewareMode: true, watch: null },
	plugins: hostVite({
		entry: 'app.ts',
		bindings: {
			onHostPrepared(host) {
				hosts.push(host)
			},
		},
		onUpdateSettled(update) {
			updates.push(update)
		},
	}),
})

try {
	await waitForUpdates(1)
	assert.equal(updates[0].outcome, 'applied', JSON.stringify(updates[0]))
	assert.equal(updates[0].error, null)
	assert.equal(hosts.length, 1)
	assert.equal(metrics.assemblyLoads, 1)

	const graph = server.environments[HOST_VITE_ENVIRONMENT].moduleGraph
	const appFile = resolve(root, 'app.ts')
	const assemblyMod = graph.getModuleById(\`\${appFile}?pluxel-assembly\`)
	assert.ok(assemblyMod, 'Expected ?pluxel-assembly module to exist')
	const assemblyImports = [...(assemblyMod.importedModules ?? [])].map((mod) => mod.file)
	assert.ok(!assemblyImports.includes(resolve(root, 'provider.ts')))
	assert.ok(!assemblyImports.includes(resolve(root, 'consumer.ts')))
	assert.ok(!assemblyImports.includes(resolve(root, 'unrelated.ts')))

	const initialHost = hosts[0]
	assert.ok(initialHost.vaultInventory)
	const providerEntry = initialHost.catalog().entries.find((e) => e.address.exportName === 'CacheProvider')
	assert.equal(providerEntry?.provenance.execution?.update.kind, 'definition-hmr')
	assert.deepEqual([...metrics.providerStarts].sort(), ['default:v1', 'east:v1'])
	assert.deepEqual(metrics.consumerReads, ['provider-v1'])
	assert.deepEqual(metrics.unrelatedStarts, [1])
	assert.deepEqual(metrics.unrelatedStops, [])

	// Edit provider.ts: must reload ONLY CacheProvider (and dependent CacheConsumer), never the Host or UnrelatedPlugin.
	await delay(75)
	await writeFile(resolve(root, 'provider.ts'), ${JSON.stringify(providerSource(2))})
	await waitForUpdates(2)
	assert.equal(updates[1].outcome, 'applied', JSON.stringify(updates[1]))
	assert.equal(updates[1].error, null)
	assert.equal(hosts.length, 1)
	assert.equal(metrics.assemblyLoads, 1)
	assert.deepEqual([...metrics.providerStops].sort(), ['default:v1', 'east:v1'])
	assert.deepEqual([...metrics.providerStarts.slice(-2)].sort(), ['default:v2', 'east:v2'])
	assert.deepEqual(metrics.consumerReads, ['provider-v1', 'provider-v2'])
	assert.deepEqual(metrics.unrelatedStarts, [1])
	assert.deepEqual(metrics.unrelatedStops, [])
	console.log('PARTIAL_HMR_WHITELIST_INLINE_REF_OK')
} finally {
	await server.close()
}
`,
		)
		const result = await promisify(execFile)(process.execPath, [driver], {
			env: { ...process.env, NODE_ENV: 'development' },
			timeout: 25_000,
		})
		expect(result.stdout).toContain('PARTIAL_HMR_WHITELIST_INLINE_REF_OK')
	}, 30_000)

	it('cancels stripping and falls back to full host reload when Provider is referenced outside whitelisted slots', async () => {
		await using fixture = await createDiskFixture({
			'package.json': JSON.stringify({ name: 'partial-hmr-fallback-fixture', type: 'module' }),
			'token.ts': `
import { BasePlugin } from '@pluxel/core'
export abstract class CacheToken extends BasePlugin {
	abstract read(): string
}
`,
			'provider.ts': providerSource(1),
			'unrelated.ts': unrelatedSource(1),
			'app.ts': `
import { defineHostApplication, plugin } from '@pluxel/host'
import { CacheProvider } from './provider.ts'

globalThis.__partialHmrMetrics.assemblyLoads += 1

export default defineHostApplication((startup) => {
	const east = CacheProvider.fork('east')
	return {
		name: 'fallback-app',
		document: 'session',
		plugins: [
			plugin(CacheProvider, { autoStart: true }),
			plugin(east, { autoStart: true }),
		],
		vaultInventory: [{ owner: east, kv: true }],
		prepare({ host }) {
			startup.bindings.onHostPrepared(host, east)
		},
	}
})
`,
		})
		await linkPluxelPackages(fixture.path)
		const driver = fixture.getPath('driver.mjs')
		await writeFile(
			driver,
			`
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from ${JSON.stringify(viteUrl)}
import { hostVite } from ${JSON.stringify(hostViteDistUrl)}
import { HOST_VITE_ENVIRONMENT } from ${JSON.stringify(hostViteInternalDistUrl)}

const root = ${JSON.stringify(fixture.path)}
const metrics = {
	assemblyLoads: 0,
	providerStarts: [],
	providerStops: [],
	consumerReads: [],
	unrelatedStarts: [],
	unrelatedStops: [],
}
globalThis.__partialHmrMetrics = metrics

const hosts = []
const updates = []
const waitForUpdates = async (count) => {
	const deadline = Date.now() + 10_000
	while (updates.length < count) {
		if (Date.now() > deadline) throw new Error(\`Timed out waiting for \${count} updates; got \${JSON.stringify(updates)}\`)
		await delay(15)
	}
}

const server = await createServer({
	root,
	configFile: false,
	logLevel: 'silent',
	server: { middlewareMode: true, watch: null },
	plugins: hostVite({
		entry: 'app.ts',
		bindings: {
			onHostPrepared(host) {
				hosts.push(host)
			},
		},
		onUpdateSettled(update) {
			updates.push(update)
		},
	}),
})

try {
	await waitForUpdates(1)
	assert.equal(updates[0].outcome, 'applied', JSON.stringify(updates[0]))
	assert.equal(updates[0].error, null)
	assert.equal(hosts.length, 1)
	assert.equal(metrics.assemblyLoads, 1)

	// Escaping CacheProvider.fork('east') into prepare() cancels stripping completely when it is the only plugin.
	const graph = server.environments[HOST_VITE_ENVIRONMENT].moduleGraph
	const appFile = resolve(root, 'app.ts')
	assert.equal(graph.getModuleById(\`\${appFile}?pluxel-assembly\`), undefined)
	const providerEntry = hosts[0].catalog().entries.find((e) => e.address.exportName === 'CacheProvider')
	assert.equal(providerEntry?.provenance.execution?.update.kind, 'host-reload')

	// Editing provider.ts cleanly triggers a full host reload.
	await delay(75)
	await writeFile(resolve(root, 'provider.ts'), ${JSON.stringify(providerSource(2))})
	await waitForUpdates(2)
	assert.equal(updates[1].outcome, 'applied', JSON.stringify(updates[1]))
	assert.equal(hosts.length, 2)
	assert.notEqual(hosts[1], hosts[0])
	assert.equal(metrics.assemblyLoads, 2)
	assert.deepEqual([...metrics.providerStarts.slice(-2)].sort(), ['default:v2', 'east:v2'])

	// Mixed case: CacheProvider referenced inside prepare() while UnrelatedPlugin remains detached.
	await delay(75)
	await writeFile(
		appFile,
		\`
import { defineHostApplication, plugin } from '@pluxel/host'
import { CacheProvider } from './provider.ts'
import { UnrelatedPlugin } from './unrelated.ts'

globalThis.__partialHmrMetrics.assemblyLoads += 1

export default defineHostApplication((startup) => ({
	name: 'mixed-fallback-app',
	document: 'session',
	plugins: [
		plugin(CacheProvider, { autoStart: true }),
		plugin(UnrelatedPlugin, { autoStart: true }),
	],
	prepare({ host }) {
		startup.bindings.onHostPrepared(host, CacheProvider.nodeAddress())
	},
}))
\`,
	)
	await waitForUpdates(3)
	assert.equal(hosts.length, 3)
	const mixedHost = hosts[2]
	const assemblyLoadsBefore = metrics.assemblyLoads

	// Editing detached UnrelatedPlugin still performs partial HMR without host reload.
	await delay(75)
	await writeFile(resolve(root, 'unrelated.ts'), ${JSON.stringify(unrelatedSource(2))})
	await waitForUpdates(4)
	assert.equal(updates[3].outcome, 'applied', JSON.stringify(updates[3]))
	assert.equal(hosts.length, 3)
	assert.equal(hosts.at(-1), mixedHost)
	assert.equal(metrics.assemblyLoads, assemblyLoadsBefore)
	assert.deepEqual(metrics.unrelatedStarts, [1, 2])
	assert.deepEqual(metrics.unrelatedStops, [1])

	// Editing non-whitelisted CacheProvider falls back cleanly to a full host reload.
	await delay(75)
	await writeFile(resolve(root, 'provider.ts'), ${JSON.stringify(providerSource(3))})
	await waitForUpdates(5)
	assert.equal(updates[4].outcome, 'applied', JSON.stringify(updates[4]))
	assert.equal(hosts.length, 4)
	assert.notEqual(hosts[3], mixedHost)
	assert.equal(metrics.assemblyLoads, assemblyLoadsBefore + 1)
	console.log('PARTIAL_HMR_FALLBACK_OK')
} finally {
	await server.close()
}
`,
		)
		const result = await promisify(execFile)(process.execPath, [driver], {
			env: { ...process.env, NODE_ENV: 'development' },
			timeout: 25_000,
		})
		expect(result.stdout).toContain('PARTIAL_HMR_FALLBACK_OK')
	}, 30_000)

	it('respects controls: eager vs on-demand during development startup', async () => {
		await using fixture = await createDiskFixture({
			'package.json': JSON.stringify({ name: 'controls-mode-fixture', type: 'module' }),
			'tsconfig.json': JSON.stringify({
				compilerOptions: {
					target: 'ES2024',
					module: 'ESNext',
					moduleResolution: 'bundler',
					experimentalDecorators: true,
					skipLibCheck: true,
					strict: true,
				},
			}),
			'owner.ts': `
import { BasePlugin, Plugin } from '@pluxel/core'
@Plugin()
export class Owner extends BasePlugin {
	ping(): string { return 'pong' }
}
`,
			'app.ts': `
import { defineHostApplication, plugin } from '@pluxel/host'
import { Owner } from './owner.ts'
export default defineHostApplication((startup) => ({
	name: 'controls-mode-app',
	document: 'session',
	plugins: [plugin(Owner, { autoStart: true })],
	prepare({ host }) {
		startup.bindings.capture(host)
	},
}))
`,
		})
		await linkPluxelPackages(fixture.path)
		const driver = fixture.getPath('driver.mjs')
		await writeFile(
			driver,
			`
import assert from 'node:assert/strict'
import { createServer } from ${JSON.stringify(viteUrl)}
import { hostVite } from ${JSON.stringify(hostViteDistUrl)}

const root = ${JSON.stringify(fixture.path)}
for (const mode of ['on-demand', 'eager']) {
	let captured
	const server = await createServer({
		root,
		configFile: false,
		logLevel: 'silent',
		server: { middlewareMode: true, watch: null },
		plugins: hostVite({
			entry: 'app.ts',
			controls: mode,
			bindings: {
				capture(host) {
					captured = host
				},
			},
		}),
	})
	try {
		assert.ok(captured, \`Host not captured for mode=\${mode}\`)
		const entry = captured.catalog().entries.find((item) => item.address.exportName === 'Owner')
		if (mode === 'eager') {
			assert.equal(entry?.provenance.control?.state, 'available', JSON.stringify(entry?.provenance.control))
			assert.equal(entry?.provenance.control?.format, 3)
			assert.equal(entry?.provenance.control?.forkable, false)
		} else {
			assert.equal(entry?.provenance.control, undefined)
		}
	} finally {
		await server.close()
	}
}
console.log('CONTROLS_MODE_OK')
`,
		)
		const result = await promisify(execFile)(process.execPath, [driver], {
			env: { ...process.env, NODE_ENV: 'development' },
			timeout: 30_000,
		})
		expect(result.stdout).toContain('CONTROLS_MODE_OK')
	}, 35_000)
})
