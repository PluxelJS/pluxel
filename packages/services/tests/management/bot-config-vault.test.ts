import { CONFIG_SCHEMA } from '@pluxel/core/toolchain'
import {
	BasePlugin,
	createKeyedReconciler,
	Plugin,
	formatPluginNodeReference,
	secret,
} from '@pluxel/core'
import { requirePluginService } from '@pluxel/core/internal'
import { createHost, fromEnv, fromSecret, plugin } from '@pluxel/host'
import { RpcStub } from 'capnweb'
import * as v from 'valibot'
import { expect, it } from 'vitest'
import { managementAccess } from '../../src/management/access'
import { createRuntimeManagementClient } from '../../src/management/client'
import { management } from '@pluxel/services/management'
import { createHostManagementTarget } from '@pluxel/services/management/endpoint'

const bot = v.object({ enabled: v.boolean(), token: v.optional(secret(v.string())) })
const schema = v.object({ bots: v.record(v.string(), bot) })

@Plugin()
class Bots extends BasePlugin {
	declare static readonly [CONFIG_SCHEMA]: typeof schema
	readonly config = this.configs.use(schema)
	readonly connections = createKeyedReconciler<v.InferOutput<typeof bot>, { token: string }>(
		this.ctx,
		{
			name: 'bots',
			async run(_id, spec) {
				if (!spec.enabled) return { state: 'disabled' }
				if (!spec.token)
					return { state: 'error', code: 'missing_credential', message: 'Configure a token.' }
				return { state: 'ready', handle: { token: spec.token } }
			},
		},
	)

	async init() {
		await this.connections.reconcile(this.config.bots)
		this.configs.onUpdate(this.config, async ({ desired }) => {
			await this.connections.reconcile(desired.bots)
		})
	}

	rotateSales(expectedManagedRevision: string) {
		return this.configs.patch(
			schema,
			{
				set: { bots: { sales: { token: 'rotated-sales-token' } } },
			},
			{ expectedManagedRevision },
		)
	}
}

it('keeps healthy bot connections across remote credential edits, plugin rotation and offline removal', async () => {
	const owner = Bots.nodeAddress()
	let yaml = `version: 1\npluginNodes:\n  '${formatPluginNodeReference(owner)}':\n    autoStart: true\n    config:\n      bots:\n        support: { enabled: true } # keep connected\n        sales: { enabled: true }\n`
	const otherDocuments = new Map<string, string>()
	await using host = await createHost({
		plugins: [
			plugin(Bots, {
				configMode: 'saved-first',
				config: {
					bots: {
						support: { enabled: true, token: fromEnv('SUPPORT') },
						ops: { enabled: false, token: fromSecret('test-ops-token') },
					},
				},
			}),
		],
		env: { SUPPORT: 'test-support-token' },
		services: [managementAccess(), management()],
		document: {
			storage: () => ({
				getText: async (key) => (key === 'pluxel.yaml' ? yaml : otherDocuments.get(key)),
				stat: async (key) => (key === 'pluxel.yaml' || otherDocuments.has(key) ? {} : undefined),
				put: async (key, text) => {
					if (key === 'pluxel.yaml') yaml = text
					else otherDocuments.set(key, text)
				},
			}),
		},
		coreConfig: { vault: { backend: 'encrypted' } },
		vaultInventory: [{ owner, kv: true }],
	})
	await host.start()
	const instance = requirePluginService(host.ctx).getInstance(Bots)!
	const support = instance.connections.require('support')
	expect(instance.connections.status('sales')).toMatchObject({
		state: 'error',
		code: 'missing_credential',
	})

	using remote = new RpcStub(createHostManagementTarget(host.ctx))
	const operator = createRuntimeManagementClient(remote)
	const initial = await operator.config.get(owner)
	expect(initial).toMatchObject({
		ok: true,
		secrets: expect.arrayContaining([
			{ path: ['bots', 'support', 'token'], source: 'env', name: 'SUPPORT', readonly: false },
			{ path: ['bots', 'ops', 'token'], source: 'code', readonly: false },
		]),
	})
	if (initial.ok === false) throw new Error(initial.message)
	const originalYaml = yaml
	const receipt = await operator.config.patch(
		owner,
		{ set: { bots: { sales: { token: 'test-sales-token' } } } },
		{ expectedManagedRevision: initial.managedRevision },
	)
	expect(receipt).toMatchObject({
		ok: true,
		application: 'applied',
		secrets: expect.arrayContaining([
			{ path: ['bots', 'sales', 'token'], source: 'saved', readonly: false },
		]),
	})
	if (receipt.ok === false) throw new Error(receipt.message)
	expect(receipt.managedRevision).not.toBe(initial.managedRevision)
	const rotated = await instance.rotateSales(receipt.managedRevision)
	expect(rotated).toMatchObject({
		ok: true,
		application: 'applied',
		config: { bots: { sales: { token: 'rotated-sales-token' } } },
	})
	expect(instance.connections.require('sales').token).toBe('rotated-sales-token')
	expect(instance.connections.require('support')).toBe(support)
	expect(yaml).toBe(originalYaml)
	expect(JSON.stringify(await operator.config.get(owner))).not.toMatch(
		/test-(sales|support|ops)-token|rotated-sales-token/,
	)
	await host.vaultInventory!.refresh()
	expect(otherDocuments.get('vault-inventory.json')).not.toContain('token')

	yaml = yaml.replace('        sales: { enabled: true }\n', '')
	await host.config.reload()
	expect(instance.connections.status('sales')).toBeUndefined()
	expect(instance.connections.require('support')).toBe(support)
	await expect(
		operator.config.patch(owner, { set: { bots: { sales: { enabled: true } } } }),
	).resolves.toMatchObject({ ok: true, application: 'applied' })
	expect(instance.connections.status('sales')).toMatchObject({
		state: 'error',
		code: 'missing_credential',
	})
})
