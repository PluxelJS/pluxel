import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parsePluginNodeReference } from '@pluxel/core'
import { requireVaultHost } from '@pluxel/core/internal'
import { sealVault } from '@pluxel/core/vault'
import { createHost } from '@pluxel/host'
import { build } from 'vite-plus'
import { createWorkspace } from './workspace'

export async function buildSealedVaultReleaseBundle() {
	await using source = await createWorkspace('sealed-vault', ['core', 'host'])
	await using buildHost = await createHost({ plugins: [] })
	const pair = await requireVaultHost(buildHost.ctx).admin.generateVaultDeployKey()
	const wrong = await requireVaultHost(buildHost.ctx).admin.generateVaultDeployKey()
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
	return {
		chunks,
		pair,
		wrong,
		value,
		input: { PLUXEL_VAULT_DEPLOY_IDENTITY: pair.privateKey },
		expected: { value, revision: 4, writable: false, certificate: 'abc' },
	}
}
