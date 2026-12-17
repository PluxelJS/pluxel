import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	formatPluginNodeReference,
	BasePlugin,
	PLUXEL_SPEC,
	Plugin,
	PluginPart,
	secret,
	type ConfigControl,
	type PluginInit,
	type PluginNodeAddress,
} from '@pluxel/core'
import { PLUGIN_LOWERING_ABI_VERSION, __setPluginConfig } from '@pluxel/core/toolchain'
import { requirePluginService } from '@pluxel/core/internal'

import * as v from 'valibot'
import { expect, it } from 'vitest'
import { plugin, createHost, fromEnv, fromFile, inlineSecret } from '../../src/index'
import { resolveHostApplication } from '../../src/internal'
import { createResolvedHost } from '../../src/host'
import { shadowedConfigPaths } from '../../src/config-store'
import { createDocumentStorage } from '../support/document-storage'
import { renderPluginDescriptors } from '../../src/control-manifest'
import { runNodeModule } from '../support/node'
import { lowerHostReplacement } from '../support/test-replacement'
import { createWorkspace, hostPackage } from '../support/workspace'

const DeploymentConfig = v.object({
	value: v.string(),
	codeOnly: v.string(),
	fileOnly: v.string(),
	envOnly: v.string(),
	savedOnly: v.optional(v.string()),
})

@Plugin()
class DeploymentOwner extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true, config: DeploymentConfig } as const
	readonly config = this.$use.config(DeploymentConfig)
}

const PrivateSchema = v.object({ value: v.optional(secret(v.string())) })

@Plugin()
class PrivateConfig extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { config: PrivateSchema } as const
	readonly config = this.$use.config(PrivateSchema)
}

it('withdraws secret metadata when a replacement schema uses an ordinary field', async () => {
	const publicSchema = v.object({ value: v.optional(v.string(), 'public default') })
	class PublicConfigImpl extends BasePlugin {
		static readonly [PLUXEL_SPEC] = { config: publicSchema } as const
	}
	const PublicConfig = lowerHostReplacement(PrivateConfig, PublicConfigImpl)
	__setPluginConfig(PublicConfig, {
		abiVersion: PLUGIN_LOWERING_ABI_VERSION,
		fieldName: 'config',
		schema: publicSchema,
	})
	const owner = PrivateConfig.nodeAddress()
	await using host = await createHost({
		coreConfig: { vault: { backend: 'encrypted' } },
		plugins: [plugin(PrivateConfig, { autoStart: true })],
	})
	await host.start()
	const saved = await host.config.patch(owner, { set: { value: 'vault only' } })
	expect(saved.ok && saved.config).toEqual({})
	expect(saved).toMatchObject({ secrets: [{ path: ['value'] }] })
	await host.updateCatalog([PublicConfig])
	expect(await host.config.get(owner)).toMatchObject({
		ok: true,
		config: { value: 'public default' },
		secrets: [],
	})
	await host.updateCatalog([PrivateConfig])
	const restored = await host.config.get(owner)
	expect(restored.ok && restored.config).toEqual({})
	expect(restored).toMatchObject({ secrets: [{ path: ['value'], source: 'saved' }] })
	expect(requirePluginService(host.ctx).getInstance(PrivateConfig)?.config.value).toBe('vault only')
})

it('reports saved paths shadowed by exact declarations or atomic ancestors', () => {
	const saved = {
		branch: { overlap: 1, savedOnly: 2 },
		array: { nested: 1 },
		nil: { nested: 1 },
		empty: {},
		open: { savedOnly: 1 },
		literal: { 'a.b': 1, toString: 2 },
	}
	const declared: Record<string, unknown> = {
		branch: { overlap: 3 },
		array: [],
		nil: null,
		empty: { child: 1 },
		open: {},
		literal: { 'a.b': 3 },
	}
	expect(shadowedConfigPaths(saved, declared, 'declared-first')).toEqual([
		['branch', 'overlap'],
		['array', 'nested'],
		['nil', 'nested'],
		['empty'],
		['literal', 'a.b'],
	])
	expect(shadowedConfigPaths(saved, undefined, 'declared-only')).toEqual([
		['branch', 'overlap'],
		['branch', 'savedOnly'],
		['array', 'nested'],
		['nil', 'nested'],
		['empty'],
		['open', 'savedOnly'],
		['literal', 'a.b'],
		['literal', 'toString'],
	])
	expect(shadowedConfigPaths(saved, declared, 'saved-first')).toEqual([])
	expect(shadowedConfigPaths(saved, undefined, 'declared-first')).toEqual([])
})

it('reads all four config layers at a deployed fork and falls back to environment on reset', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-config-layers-'))
	try {
		await writeFile(
			join(root, 'deployment.json'),
			JSON.stringify({
				value: 'file',
				fileOnly: 'from-file',
			}),
		)
		const owner = DeploymentOwner.fork('deployment').nodeAddress()
		const storage = createDocumentStorage()
		const document = JSON.stringify({
			version: 1,
			pluginNodes: {
				[formatPluginNodeReference(owner)]: { config: { value: 'saved', savedOnly: 'from-saved' } },
			},
		})
		await storage.put('pluxel.yaml', document)
		const resolved = await resolveHostApplication(
			() => ({
				plugins: [
					plugin(DeploymentOwner, {
						forks: {
							deployment: {
								config: [
									{ value: 'code', codeOnly: 'from-code' },
									fromFile('deployment.json'),
									{ value: fromEnv('VALUE'), envOnly: fromEnv('ENV_ONLY') },
								],
								configMode: 'saved-first',
							},
						},
					}),
				],
				document: { storage: () => storage },
			}),
			{ root, mode: 'test', env: { VALUE: 'environment', ENV_ONLY: 'from-env' }, bindings: {} },
		)
		await using host = await createResolvedHost(resolved)
		await host.start()
		await host.startNode(owner)
		const result = await host.config.get(owner)
		expect(result).toMatchObject({
			ok: true,
			application: 'applied',
			managedInput: { value: 'saved', savedOnly: 'from-saved' },
			config: {
				value: 'saved',
				codeOnly: 'from-code',
				fileOnly: 'from-file',
				envOnly: 'from-env',
				savedOnly: 'from-saved',
			},
		})
		expect(await storage.getText('pluxel.yaml')).toBe(document)
		if (result.ok === false) throw new Error(result.message)
		await expect(
			host.config.reset(owner, [['value']], { expectedManagedRevision: result.managedRevision }),
		).resolves.toMatchObject({
			ok: true,
			config: { value: 'environment' },
			managedInput: { savedOnly: 'from-saved' },
			persistence: { status: 'confirmed' },
			sources: expect.arrayContaining([
				expect.objectContaining({ path: ['value'], kind: 'env', name: 'VALUE' }),
			]),
		})
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

const PartConfig = v.object({
	value: v.string(),
	retained: v.optional(v.number()),
	token: v.optional(secret(v.string())),
})
const RootConfig = v.object({ title: v.optional(v.string(), 'schema-default') })

class ConfiguredPart extends PluginPart<PartOwner> {
	static readonly [PLUXEL_SPEC] = { config: PartConfig } as const
	readonly config = this.$use.config(PartConfig)
	private control!: ConfigControl<typeof PartConfig>
	protected init(init: PluginInit) {
		this.control = init.configControl(this.config)
	}
	getConfig() {
		return this.control.get()
	}
}

@Plugin()
class PartOwner extends BasePlugin {
	static readonly [PLUXEL_SPEC] = {
		forkable: true,
		config: RootConfig,
		parts: { part: ConfiguredPart },
	} as const
	readonly part = this.$use.part(ConfiguredPart)
	readonly config = this.$use.config(RootConfig)
}

it('selects and validates Part subtrees within each default or fork owner record', async () => {
	const owner = PartOwner.nodeAddress()
	const fork = PartOwner.fork('tenant').nodeAddress()
	const storage = createDocumentStorage()
	await storage.put(
		'pluxel.yaml',
		JSON.stringify({
			version: 1,
			pluginNodes: Object.fromEntries(
				[owner, fork].map((node) => [
					formatPluginNodeReference(node),
					{ config: { part: { value: 'saved', retained: 7 } } },
				]),
			),
		}),
	)
	await using host = await createHost({
		plugins: [
			plugin(PartOwner, {
				config: { part: { value: 'declared-default' } },
				forks: {
					tenant: {
						config: { part: { value: 'declared-fork' } },
						configMode: 'saved-first',
					},
				},
			}),
		],
		document: { storage: () => storage },
	})
	await host.start()
	await host.startNode(owner)
	await host.startNode(fork)
	expect(await host.config.get(owner)).toMatchObject({
		ok: true,
		mode: 'declared-first',
		application: 'applied',
		config: { title: 'schema-default', part: { value: 'declared-default', retained: 7 } },
	})
	const before = await host.config.get(fork)
	expect(before).toMatchObject({
		ok: true,
		mode: 'saved-first',
		application: 'applied',
		config: { title: 'schema-default', part: { value: 'saved', retained: 7 } },
	})
	await expect(host.config.patch(fork, { set: { part: { value: 42 } } })).resolves.toMatchObject({
		ok: false,
		code: 'validation_failed',
		effectiveInput: { part: { value: 42, retained: 7 } },
	})
	expect(await host.config.get(fork)).toEqual(before)
	await expect(host.config.reset(fork, [['part', 'value']])).resolves.toMatchObject({
		ok: true,
		managedInput: { part: { retained: 7 } },
		config: { title: 'schema-default', part: { value: 'declared-fork', retained: 7 } },
	})
	expect(await host.config.get(owner)).toMatchObject({
		ok: true,
		managedInput: { part: { value: 'saved', retained: 7 } },
		config: { title: 'schema-default', part: { value: 'declared-default', retained: 7 } },
	})
})

function packageNode(exportName: string, forkId?: string): PluginNodeAddress {
	return {
		definition: {
			entry: { kind: 'package-root', packageName: '@fixture/config-layers' },
			exportName,
		},
		...(forkId === undefined
			? { variant: 'default' as const }
			: { variant: 'fork' as const, forkId }),
	}
}

it('applies global and exact-node modes to a later directory publication with multiple package exports', async () => {
	await using workspace = await createWorkspace('config-layers-native')
	const { root } = workspace
	await mkdir(join(root, 'entries'))
	await mkdir(join(root, 'package'))
	await writeFile(
		join(root, 'package/package.json'),
		JSON.stringify({ name: '@fixture/config-layers', version: '1.0.0', type: 'module' }),
	)
	const nodes = {
		later: packageNode('Later'),
		separate: packageNode('Separate'),
		east: packageNode('Later', 'east'),
		absent: packageNode('Later', 'absent'),
	}
	await writeFile(
		join(root, 'control.mjs'),
		renderPluginDescriptors(
			[nodes.later, nodes.separate].map(({ definition }) => ({
				exportName: definition.exportName,
				descriptor: {
					format: 3,
					definition,
					forkable: true,
					contracts: {
						config: `sha256:${'a'.repeat(64)}`,
						instance: `sha256:${'b'.repeat(64)}`,
					},
				},
			})),
		),
	)
	await writeFile(
		join(root, 'package/index.mjs'),
		`import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core';
import { __setPluginConfig, __setPluginDefinition } from '@pluxel/core/toolchain';
import * as v from 'valibot';
globalThis.configLayerModuleLoads = (globalThis.configLayerModuleLoads ?? 0) + 1;
const schema = v.object({value:v.string()});
class Later extends BasePlugin {
 static [PLUXEL_SPEC] = { forkable: true, config: schema };
 config = this.$use.config(schema);
}
class Separate extends BasePlugin {
 static [PLUXEL_SPEC] = { forkable: true, config: schema };
 config = this.$use.config(schema);
}
for (const [plugin, definition] of [[Later,${JSON.stringify(nodes.later.definition)}],[Separate,${JSON.stringify(nodes.separate.definition)}]]) {
 Plugin()(plugin);
 __setPluginConfig(plugin,{abiVersion:${PLUGIN_LOWERING_ABI_VERSION},fieldName:'config',schema});
 __setPluginDefinition(plugin,{abiVersion:${PLUGIN_LOWERING_ABI_VERSION},kind:'plugin',forkable:true,definition});
}
export { Later, Separate };
`,
	)
	await writeFile(
		join(root, 'app.mjs'),
		`import {Later,Separate} from './control.mjs';
export default ({bindings}) => ({
 sources:[{directory:'entries',include:['*.mjs']}],
 externalPlugins:[
  {definition:Later,autoStart:Boolean(bindings.activate),forks:{
   east:{configMode:'declared-first',config:{value:'declared-east'}},
   absent:{deploy:false,configMode:'declared-only',config:{value:'never-materialized'}}
  }},
  {definition:Separate,configMode:'declared-only',config:{value:'declared-separate'}}
 ],
 document:{storage:()=>bindings.storage}, config:{mode:'saved-first'},
 policy:{modes:{autoStart:'declared-only'}}
});`,
	)
	const result = await runNodeModule(
		`
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {formatPluginNodeReference} from '@pluxel/core';
const {runHostApplication,createHost,plugin}=await import(${JSON.stringify(new URL('dist/index.mjs', hostPackage).href)});
const {requirePluginService}=await import('@pluxel/core/internal');
const root=${JSON.stringify(root)},nodes=${JSON.stringify(nodes)};
const document=JSON.stringify({version:1,pluginNodes:Object.fromEntries(Object.values(nodes).map(owner=>[formatPluginNodeReference(owner),{config:{value:'saved-'+(owner.variant==='fork'?owner.forkId:owner.definition.exportName)}}]))});
let writes=0;
const storage={async getText(){return document},async put(){writes++},async stat(){return {}}};
const options={startup:{root,mode:'production',env:{},bindings:{storage}}};
const initial=await runHostApplication({entry:'app.mjs',...options});
try {
 assert.equal(initial.catalog().entries.length,0);
 assert.equal(globalThis.configLayerModuleLoads,undefined);
 assert.equal((await initial.config.get(nodes.east)).code,'node_unavailable');
 await writeFile(root+'/entries/published.mjs',"export {Later,Separate} from '../package/index.mjs'");
 assert.equal(initial.catalog().entries.length,0,'native source publications take effect at the next Host');
} finally {await initial.close()}
const host=await runHostApplication({entry:'app.mjs',startup:{...options.startup,bindings:{storage,activate:true}}});
try {
 assert.equal(globalThis.configLayerModuleLoads,1);
 assert.equal(host.catalog().entries.length,2);
 assert.equal(requirePluginService(host.ctx).isRunning(nodes.later),true,'generated startup address selects the discovered implementation');
 for (const [owner,mode,value] of [[nodes.later,'saved-first','saved-Later'],[nodes.separate,'declared-only','declared-separate'],[nodes.east,'declared-first','declared-east']]) {
  const result=await host.config.get(owner);
  assert.equal(result.ok,true);assert.equal(result.mode,mode);assert.equal(result.config.value,value);
 }
 assert.equal((await host.config.get(nodes.absent)).code,'node_unavailable','config records must not create forks');
 const policy=await host.policy.get();assert.equal(policy.ok,true);assert.deepEqual(policy.managedInput,{});assert.deepEqual(policy.effective.forks,[nodes.east]);
 assert.equal(writes,0,'loading and reading must not seed managed records');
 const {Later}=await import(root+'/package/index.mjs');
 await assert.rejects(createHost({plugins:[plugin(Later)],externalPlugins:[{definition:nodes.later.definition}]}),
  error=>error.message.includes('externalPlugins[0] duplicates plugins[0]'));
 await assert.rejects(createHost({externalPlugins:[{definition:{invalid:true},config:{value:'bad'}}]}),/must be a Plugin definition target/);
 console.log('CONFIG_LAYERS_NATIVE_OK');
} finally {await host.close()}
`,
		15000,
	)
	expect(result.stdout.trim()).toBe('CONFIG_LAYERS_NATIVE_OK')
}, 30000)

it('reports unverified credentials and rejects plaintext before returning an offline draft', async () => {
	await using workspace = await createWorkspace('config-credentials-preflight')
	const { root } = workspace
	const owner = packageNode('Credentials')
	const ref = formatPluginNodeReference(owner)
	await writeFile(
		join(root, 'app.mjs'),
		`import { BasePlugin, PLUXEL_SPEC, Plugin, secret } from '@pluxel/core';
import { __setPluginConfig, __setPluginDefinition } from '@pluxel/core/toolchain';
import { plugin } from '@pluxel/host';
import * as v from 'valibot';
const schema = v.object({ count: v.number(), token: secret(v.string()) });
class Credentials extends BasePlugin {
 static [PLUXEL_SPEC] = { config: schema };
 config = this.$use.config(schema);
}
Plugin()(Credentials);
__setPluginConfig(Credentials,{abiVersion:${PLUGIN_LOWERING_ABI_VERSION},fieldName:'config',schema});
__setPluginDefinition(Credentials,{abiVersion:${PLUGIN_LOWERING_ABI_VERSION},kind:'plugin',definition:${JSON.stringify(owner.definition)}});
export default () => ({ plugins: [plugin(Credentials)] });
`,
	)
	const result = await runNodeModule(
		`
import assert from 'node:assert/strict';
import { readDeploymentFile, patchDeploymentConfig, writeDeploymentFile } from '@pluxel/host/internal/deployment-file';
import { validateDeploymentText } from '@pluxel/host/internal/validate-deployment';
const root = ${JSON.stringify(root)}, node = ${JSON.stringify(ref)};
const options = { root, application:'app.mjs' };
const file = await readDeploymentFile(root + '/pluxel.yaml');
const draft = await patchDeploymentConfig(file, [{node, set:{count:2}}], options);
const report = await validateDeploymentText({...options,file:file.file,text:draft.text});
assert.deepEqual(report.nodes, [{node,status:'valid'}]);
assert.deepEqual(report.unverifiedSecrets,[{node,path:['token']}]);
await writeDeploymentFile(draft);
await assert.rejects(
 patchDeploymentConfig(file,[{node,set:{count:2,token:'literal-secret'}}],options),
 error => error.code === 'secret_in_plaintext_config' && !error.message.includes('literal-secret')
);
const ordinaryError = await validateDeploymentText({...options,file:file.file,text:draft.text.replace('count: 2','count: invalid')});
assert.equal(ordinaryError.nodes[0].status,'invalid');
const fork = node + '#fork=inactive';
const plaintext = await validateDeploymentText({...options,file:file.file,text:JSON.stringify({
 version:1,pluginNodes:{[fork]:{config:{count:1,token:'literal-secret'}}}
})});
assert.equal(plaintext.nodes.find(entry=>entry.node===fork).issues[0].code,'secret_in_plaintext_config');
assert.doesNotMatch(JSON.stringify(plaintext),/literal-secret/);
console.log('PREFLIGHT_OK');
`,
	)
	expect(result.stdout.trim()).toBe('PREFLIGHT_OK')
})

it('projects Part credential paths relative to the current occurrence and fork', async () => {
	await using host = await createHost({
		document: 'session',
		plugins: [
			plugin(PartOwner, {
				autoStart: true,
				config: { part: { value: 'default', token: inlineSecret('default-credential') } },
				forks: {
					tenant: {
						autoStart: true,
						config: { part: { value: 'tenant', token: inlineSecret('fork-credential') } },
					},
				},
			}),
		],
	})
	await host.start()
	const service = requirePluginService(host.ctx)
	for (const [node, token] of [
		[PartOwner.nodeAddress(), 'default-credential'],
		[PartOwner.fork('tenant').nodeAddress(), 'fork-credential'],
	] as const) {
		const instance = service.getInstance(node) as PartOwner
		const snapshot = await host.config.get(node)
		expect(snapshot).toMatchObject({
			ok: true,
			secrets: [{ path: ['part', 'token'], source: 'code', readonly: true }],
		})
		expect(JSON.stringify(snapshot)).not.toContain(token)
		await expect(instance.part.getConfig()).resolves.toMatchObject({
			ok: true,
			config: { token },
			secrets: [{ path: ['token'], source: 'code', readonly: true }],
		})
	}
})
