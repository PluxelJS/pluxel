import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	BasePlugin,
	createKeyedReconciler,
	formatPluginNodeReference,
	Plugin,
	PLUXEL_SPEC,
	secret,
	type ConfigControl,
	type PluginInit,
} from '@pluxel/core'
import { requirePluginService, requireVaultHost } from '@pluxel/core/internal'
import { createHost, fromEnv, inlineSecret, plugin } from '@pluxel/host'
import { elysia } from '@pluxel/services/elysia'
import { listenElysia } from '@pluxel/services/elysia/node'
import { management } from '@pluxel/services/management'
import { createRuntimeManagementClient } from '@pluxel/services/management/client'
import { createHostManagementTarget } from '@pluxel/services/management/endpoint'
import {
	createRuntimeSessionClient,
	readRuntimeAuthenticationStep,
} from '@pluxel/services/management/session'
import { RpcStub } from 'capnweb'
import * as v from 'valibot'
import { expect, it } from 'vitest'
import { managementAccess } from '../../src/management/access'
import { managementHttp } from '../../src/management/http'
import { createManagementTls } from './fixtures/management-tls'
import { SCRIPT_TEST_PASSWORD, ScriptCliAuthentication } from './fixtures/script-cli-auth'

const bot = v.object({ enabled: v.boolean(), token: v.optional(secret(v.string())) })
const schema = v.object({ bots: v.record(v.string(), bot) })

@Plugin()
class Bots extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { config: schema } as const
	readonly config = this.$use.config(schema)
	private configControl!: ConfigControl<typeof schema>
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

	override async init(init: PluginInit) {
		this.configControl = init.configControl(this.config)
		await this.connections.reconcile(this.config.bots)
		init.onConfigUpdate(this.config, async ({ desired }) => {
			await this.connections.reconcile(desired.bots)
		})
	}

	rotateSales(expectedManagedRevision: string) {
		return this.configControl.patch(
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
						ops: { enabled: false, token: inlineSecret('test-ops-token') },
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
	await host.deployment.reload()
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

it('provisions a plugin credential and returns selected Vault metadata over headless Management', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'pluxel-vault-metadata-'))
	try {
		const { address, tls, socket } = await createManagementTls(directory)
		const owner = ScriptCliAuthentication.nodeAddress()
		const namespace = 'chat'
		const secretValue = 'present-value-never-on-the-wire'
		const blobSecret = 'blob-value-never-on-the-wire'
		await using host = await createHost({
			plugins: [
				plugin(ScriptCliAuthentication, {
					vault: { 'other-namespace-name': inlineSecret(secretValue) },
				}),
			],
			services: [elysia(), managementAccess(), management(), managementHttp()],
			document: 'session',
			coreConfig: { vault: { backend: 'encrypted' } },
		})
		await host.start()
		await host.startNode(owner)
		const listener = await listenElysia(host, { hostname: address, port: 0, tls })
		const endpoint = `https://${address}:${listener.address.port}`
		const received: string[] = []
		using session = createRuntimeSessionClient({
			endpoint,
			webSocket(url) {
				const ws = socket(endpoint, url)
				ws.addEventListener('message', (event) => received.push(String(event.data)))
				return ws
			},
		})
		const challenge = await session.bootstrap(() => {})
		expect(challenge.kind).toBe('authentication-required')
		expect(challenge).not.toHaveProperty('management')
		if (challenge.kind !== 'authentication-required') throw new Error('Expected password challenge')
		expect(
			await readRuntimeAuthenticationStep(
				challenge.authentication.submitDto({ password: SCRIPT_TEST_PASSWORD }),
			),
		).toMatchObject({ kind: 'authenticated' })
		const authenticated = await session.bootstrap(() => {})
		if (authenticated.kind !== 'management')
			throw new Error('Expected a headless authenticated Management session')
		const { vault } = createRuntimeManagementClient(authenticated.management).security
		await expect(vault.metadata({ owner })).rejects.toThrow('Runtime control operation failed')
		await expect(vault.metadata({ owner, namespace: '', kv: true })).rejects.toThrow(
			'Runtime control operation failed',
		)
		expect(await requireVaultHost(host.ctx).admin.describe()).toMatchObject({
			present: false,
			unlocked: false,
		})
		const instance = requirePluginService(host.ctx).getInstance(owner)!
		await instance.ctx.vault.kv({ namespace }).set('token', secretValue)
		await instance.ctx.vault.blobs({ namespace }).open('certificate').writeText(blobSecret)
		const kv = [{ key: 'token', exists: true, revision: 1, source: 'kv', writable: true }]
		expect(await vault.metadata({ owner, namespace, kv: true })).toEqual({ kv })
		expect(await vault.metadata({ owner, namespace, blobs: true })).toEqual({
			blobs: ['certificate'],
		})
		expect(await vault.metadata({ owner, namespace, kv: true, blobs: true })).toEqual({
			kv,
			blobs: ['certificate'],
		})
		const scopes = await vault.scopes()
		const wireOwner = { definition: owner.definition, variant: owner.variant }
		expect(scopes).toEqual([
			{ owner: wireOwner, namespace, kvCount: 1, blobCount: 1, active: true },
			{ owner: wireOwner, kvCount: 1, blobCount: 0, active: true },
		])
		const replacement = 'new-credential-available-only-to-the-plugin'
		await expect(
			vault.provision({
				owner,
				namespace,
				key: 'replacement',
				kind: 'kv',
				action: 'set',
				value: replacement,
			}),
		).resolves.toBeUndefined()
		expect(await instance.ctx.vault.kv({ namespace }).get('replacement')).toMatchObject({
			value: replacement,
		})
		const payload = new Uint8Array(300 * 1024).fill(61)
		await vault.provision({
			owner,
			namespace,
			key: 'large',
			kind: 'blob',
			action: 'set',
			bytes: payload,
		})
		const stored = await instance.ctx.vault.blobs({ namespace }).open('large').readBytes()
		expect(stored?.length).toBe(payload.length)
		expect(
			await vault.metadata({ owner, namespace, blobs: true }, { after: 'certificate', limit: 1 }),
		).toEqual({ blobs: ['large'] })
		await vault.provision({ owner, namespace, key: 'replacement', kind: 'kv', action: 'delete' })
		expect(await instance.ctx.vault.kv({ namespace }).get('replacement')).toMatchObject({
			exists: false,
		})
		const wire = received.join('\n')
		expect(wire).toContain('token')
		expect(wire).toContain('certificate')
		for (const undisclosed of [secretValue, blobSecret, replacement, 'other-namespace-name'])
			expect(wire).not.toContain(undisclosed)
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})
