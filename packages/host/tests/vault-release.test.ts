import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parsePluginNodeReference } from '@pluxel/core'
import { requireVaultHost } from '@pluxel/core/internal'
import { sealVault } from '@pluxel/core/vault'
import { createHost } from '@pluxel/host'
import { Miniflare } from 'miniflare'
import { chromium } from 'playwright-core'
import { build } from 'vite-plus'
import { expect, it } from 'vitest'
import { createWorkspace } from './support/workspace'

it('reads the same single-file Vault application in Node, workerd and Chromium', async () => {
	await using source = await createWorkspace('sealed-vault', ['core', 'host'])
	await using buildHost = await createHost({ plugins: [] })
	const pair = await requireVaultHost(buildHost.ctx).admin.generateVaultDeployKey()
	const owner = parsePluginNodeReference('package:vault-release-fixture::Credentials')
	const value = crypto.randomUUID()
	const ciphertext = await sealVault(
		[
			{ owner, kind: 'kv', key: 'token', revision: 4, value },
			{ owner, kind: 'blob', key: 'certificate', bytes: Uint8Array.of(97, 98, 99) },
		],
		[pair.publicKey],
	)
	await writeFile(
		join(source.root, 'entry.js'),
		`
import { BasePlugin, Plugin } from '@pluxel/core'
import { __setPluginDefinition, PLUGIN_LOWERING_ABI_VERSION } from '@pluxel/core/toolchain'
import { createWorkerHost, portablePlugin } from '@pluxel/host/cloudflare'
class Credentials extends BasePlugin {
 async read(){
  try {
  const record=await this.ctx.vault.kv().get('token')
  const certificate=await this.ctx.vault.blobs().open('certificate').readText()
  return {value:record.value,revision:record.revision,writable:record.writable,certificate}
  } catch (error) { return {error:error.code} }
 }
}
Plugin()(Credentials)
__setPluginDefinition(Credentials,{abiVersion:PLUGIN_LOWERING_ABI_VERSION,kind:'plugin',definition:{entry:{kind:'package-root',packageName:'vault-release-fixture'},exportName:'Credentials'}})
const ciphertext=Uint8Array.from(atob('${Buffer.from(ciphertext).toString('base64')}'), c=>c.charCodeAt(0))
const host=createWorkerHost(startup=>({plugins:[portablePlugin(Credentials,{autoStart:true})],coreConfig:{vault:{backend:'sealed',ciphertext,deployIdentity:startup.env.PLUXEL_VAULT_DEPLOY_IDENTITY}}}))
export async function read(env,ctx={waitUntil(){}}) {
 return host.run({env,ctx},async sdk=>(await sdk.plugin(Credentials.nodeAddress()).instance()).instance.read())
}
export default {async fetch(req,env,ctx){return Response.json(await read(env,ctx))}}
`,
	)
	const output = await build({
		configFile: false,
		root: source.root,
		logLevel: 'silent',
		resolve: {
			conditions: ['@pluxel/source', 'workerd', 'worker', 'browser', 'module', 'production'],
		},
		build: {
			write: false,
			target: 'esnext',
			sourcemap: true,
			minify: false,
			lib: { entry: join(source.root, 'entry.js'), formats: ['es'], fileName: () => 'app.mjs' },
			rolldownOptions: { output: { codeSplitting: false } },
		},
	})
	const bundle = Array.isArray(output) ? output[0] : output
	if (!bundle || !('output' in bundle)) throw Error('Expected a built Vault application')
	const chunks = bundle.output.filter((c) => c.type === 'chunk')
	expect(chunks).toHaveLength(1)
	const chunk = chunks[0]!
	expect([...chunk.imports, ...chunk.dynamicImports].filter((id) => id !== chunk.fileName)).toEqual(
		[],
	)
	expect(chunk.fileName).toBe('app.mjs')
	const artifacts = chunk.code + JSON.stringify(chunk.map)
	expect(artifacts).not.toContain(pair.privateKey)
	expect(artifacts).not.toContain(value)
	const input = { PLUXEL_VAULT_DEPLOY_IDENTITY: pair.privateKey }
	const expected = { value, revision: 4, writable: false, certificate: 'abc' }
	const release = await mkdtemp(join(tmpdir(), 'pluxel-vault-release-'))
	try {
		await mkdir(join(release, 'empty'))
		await writeFile(join(release, 'empty', 'app.mjs'), chunk.code)
		const wrong = await requireVaultHost(buildHost.ctx).admin.generateVaultDeployKey()
		for (const [env, result] of [
			[input, expected],
			[{}, { error: 'missing_identity' }],
			[{ PLUXEL_VAULT_DEPLOY_IDENTITY: wrong.privateKey }, { error: 'decrypt_failed' }],
		] as const) {
			const node = await promisify(execFile)(
				process.execPath,
				[
					'--input-type=module',
					'-e',
					"const {read} = await import('./app.mjs'); console.log(JSON.stringify(await read({PLUXEL_VAULT_DEPLOY_IDENTITY:process.env.PLUXEL_VAULT_DEPLOY_IDENTITY})))",
				],
				{ cwd: join(release, 'empty'), env },
			)
			expect(JSON.parse(node.stdout.trim())).toEqual(result)
		}
	} finally {
		await rm(release, { recursive: true, force: true })
	}
	const worker = new Miniflare({
		host: '127.0.0.1',
		port: 0,
		workers: [
			{
				config: {
					name: 'sealed-vault',
					compatibilityDate: '2026-11-03',
					compatibilityFlags: ['no_nodejs_compat', 'no_nodejs_compat_v2'],
					manifest: {
						mainModule: 'app.mjs',
						modules: { 'app.mjs': { type: 'esm', contents: chunk.code } },
					},
					env: { PLUXEL_VAULT_DEPLOY_IDENTITY: { type: 'text', value: pair.privateKey } },
				},
			},
		],
	})
	try {
		const r = await worker.dispatchFetch('https://vault.test/')
		expect(r.status).toBe(200)
		expect(await r.json()).toEqual(expected)
	} finally {
		await worker.dispose()
	}
	const browser = process.env.PLAYWRIGHT_WS_ENDPOINT
		? await chromium.connect(process.env.PLAYWRIGHT_WS_ENDPOINT)
		: await chromium.launch()
	try {
		const page = await browser.newPage()
		await page.route('https://vault.test/**', (route) =>
			route.fulfill({ contentType: 'text/html', body: '<title>Vault</title>' }),
		)
		await page.goto('https://vault.test/')
		await page.route('https://vault.test/app.mjs', (route) =>
			route.fulfill({ contentType: 'text/javascript', body: chunk.code }),
		)
		await page.addScriptTag({
			content: "globalThis.readVault = env => import('/app.mjs').then(({read}) => read(env))",
		})
		const result = await page.evaluate(
			(env) => Reflect.apply(Reflect.get(globalThis, 'readVault'), globalThis, [env]),
			input,
		)

		expect(result).toEqual(expected)
	} finally {
		await browser.close()
	}
}, 60_000)
