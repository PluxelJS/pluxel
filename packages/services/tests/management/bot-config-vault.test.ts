import { BasePlugin, Plugin, formatPluginNodeReference } from '@pluxel/core'
import { requirePluginService } from '@pluxel/core/internal'
import { createHost } from '@pluxel/host'
import { RpcStub } from 'capnweb'
import * as v from 'valibot'
import { expect, it } from 'vitest'
import { managementAccess } from '../../src/management/access'
import { createRuntimeManagementClient } from '../../src/management/client'
import { createHostManagementTarget, management } from '../../src/management/service'

const schema = v.object({
	bots: v.record(v.string(), v.object({ enabled: v.boolean(), tokenKey: v.string() })),
})

@Plugin()
class Bots extends BasePlugin {
	readonly config = this.configs.use(schema)
	readonly connections = new Map<string, { token: string }>()
	adoptions = 0
	private intent: v.InferOutput<typeof schema>['bots'] = {}
	private tokens = new Map<string, string>()

	async init() {
		const watch = await this.ctx.vault.kv().watchPrefix<string>('token-', (entry) => {
			if (entry.value === undefined) this.tokens.delete(entry.key)
			else this.tokens.set(entry.key, entry.value)
			for (const [id, bot] of Object.entries(this.intent)) {
				if (bot.tokenKey === entry.key) this.connect(id)
			}
		})
		for (const entry of watch.snapshots) {
			if (entry.value !== undefined) this.tokens.set(entry.key, entry.value)
		}
		this.intent = this.config.bots
		for (const id of Object.keys(this.intent)) this.connect(id)
		this.configs.onUpdate(this.config, ({ desired }) => {
			this.adoptions++
			this.intent = desired.bots
			for (const id of new Set([...this.connections.keys(), ...Object.keys(this.intent)]))
				this.connect(id)
			if (Object.entries(this.intent).some(([id, bot]) => bot.enabled && !this.connections.has(id)))
				throw new Error('A configured bot is waiting for its credential')
		})
	}

	private connect(id: string) {
		const bot = this.intent[id]
		const token = bot?.enabled ? this.tokens.get(bot.tokenKey) : undefined
		if (!token) this.connections.delete(id)
		else if (this.connections.get(id)?.token !== token) this.connections.set(id, { token })
	}

	enableSales(expectedManagedRevision: string) {
		return this.configs.patch(
			schema,
			{ set: { bots: { ...this.intent, sales: { enabled: true, tokenKey: 'token-sales' } } } },
			{ expectedManagedRevision },
		)
	}

	installSalesToken() {
		return this.ctx.vault.kv().set('token-sales', 'secret-sales')
	}
}

it('keeps healthy bot connections through offline, remote and plugin edits, missing credentials and retry', async () => {
	const owner = Bots.nodeAddress()
	let yaml = `version: 1\npluginNodes:\n  '${formatPluginNodeReference(owner)}':\n    autoStart: true\n    config:\n      bots:\n        support: { enabled: true, tokenKey: token-support } # keep connected\n        sales: { enabled: true, tokenKey: token-sales }\n`
	const otherDocuments = new Map<string, string>()
	await using host = await createHost({
		plugins: [{ plugin: Bots }],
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
		vaultBindings: [{ owner, key: 'token-support', source: 'env', value: 'secret-support' }],
		vaultInventory: [{ owner, kv: true }],
	})
	await host.start()
	const instance = requirePluginService(host.ctx).getInstance(owner) as Bots
	const support = instance.connections.get('support')
	expect(support).toBeDefined()
	expect(instance.connections.has('sales')).toBe(false)
	using remote = new RpcStub(createHostManagementTarget(host.ctx))
	const operator = createRuntimeManagementClient(remote)
	const initial = await operator.config.get(owner)
	if (initial.ok === false) throw new Error(initial.message)
	const disabled = await operator.config.patch(
		owner,
		{
			set: {
				bots: { ...instance.config.bots, sales: { enabled: false, tokenKey: 'token-sales' } },
			},
		},
		{ expectedManagedRevision: initial.managedRevision },
	)
	if (disabled.ok === false) throw new Error(disabled.message)
	expect(disabled.application).toBe('applied')
	const waiting = await instance.enableSales(disabled.managedRevision)
	expect(waiting).toMatchObject({ ok: true, application: 'saved-not-applied' })
	if (waiting.ok === false) throw new Error(waiting.code)
	expect(await operator.config.get(owner)).toMatchObject({
		desiredRevision: waiting.desiredRevision,
		application: 'saved-not-applied',
	})

	await instance.installSalesToken()
	await expect.poll(() => instance.connections.has('sales')).toBe(true)
	const sales = instance.connections.get('sales')
	expect(await operator.config.apply(owner, waiting.desiredRevision)).toMatchObject({
		ok: true,
		application: 'applied',
	})
	expect(instance.connections.get('sales')).toBe(sales)
	const notifications = instance.adoptions
	await host.vaultInventory!.refresh()
	expect(instance.adoptions).toBe(notifications)
	expect(otherDocuments.get('vault-inventory.json')).toContain('token-sales')
	expect(yaml).not.toContain('secret-')
	expect(yaml).toContain('# keep connected')

	yaml = yaml.replace('sales: { enabled: true', 'sales: { enabled: false')
	await host.config.reload()
	expect(instance.connections.has('sales')).toBe(false)
	expect(instance.connections.get('support')).toBe(support)
	expect(requirePluginService(host.ctx).getInstance(owner)).toBe(instance)
})
