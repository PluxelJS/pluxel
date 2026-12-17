import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BasePlugin, formatPluginNodeReference, Plugin, PLUXEL_SPEC } from '@pluxel/core'
import { plugin, createHost } from '@pluxel/host'
import { createScriptScope } from '@pluxel/host/internal/agent/host'
import { elysia } from '@pluxel/services/elysia'
import { listenElysia } from '@pluxel/services/elysia/node'
import { createRuntimeManagementClient } from '@pluxel/services/management/client'
import {
	createRuntimeSessionClient,
	readRuntimeAuthenticationStep,
} from '@pluxel/services/management/session'
import * as v from 'valibot'
import { expect, it } from 'vitest'
import { managementAccess } from '../../src/management/access'
import { managementHttp } from '../../src/management/http'
import { management } from '@pluxel/services/management'
import { ScriptCliAuthentication, SCRIPT_TEST_PASSWORD } from './fixtures/script-cli-auth'
import { createManagementTls } from './fixtures/management-tls'

const AttachmentsConfig = v.object({
	attachment: v.optional(v.instance(Blob)),
	'a.b': v.optional(v.number()),
	count: v.optional(v.number()),
})

@Plugin()
class Attachments extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { config: AttachmentsConfig } as const
	readonly config = this.$use.config(AttachmentsConfig)
}

it('round-trips a large attachment and adopts the exact previewed revision through Management', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'pluxel-deploy-rpc-'))
	try {
		const { address, socket, tls } = await createManagementTls(directory)
		const owner = Attachments.nodeAddress()
		const reference = formatPluginNodeReference(owner)
		const key = 'pluxel.yaml'
		const files = new Map([
			[key, `version: 1\npluginNodes:\n  '${reference}':\n    config:\n      count: 1\n`],
		])
		await using host = await createHost({
			plugins: [plugin(ScriptCliAuthentication), plugin(Attachments)],
			services: [elysia(), managementAccess(), management(), managementHttp()],
			document: {
				storage: () => ({
					async getText(path) {
						return files.get(path)
					},
					async put(path, value) {
						files.set(path, value)
					},
					async stat(path) {
						return files.has(path) ? {} : undefined
					},
				}),
			},
		})
		await host.start()
		await host.startNode(ScriptCliAuthentication.nodeAddress())
		const listener = await listenElysia(host, { hostname: address, port: 0, tls })
		const endpoint = `https://${address}:${listener.address.port}`
		using session = createRuntimeSessionClient({
			endpoint,
			webSocket: (url) => socket(endpoint, url),
		})
		const challenge = await session.bootstrap(() => {})
		if (challenge.kind !== 'authentication-required')
			throw new Error('Expected authentication challenge')
		expect(
			await readRuntimeAuthenticationStep(
				challenge.authentication.submitDto({ password: SCRIPT_TEST_PASSWORD }),
			),
		).toMatchObject({ kind: 'authenticated' })
		const authenticated = await session.bootstrap(() => {})
		if (authenticated.kind === 'authentication-required')
			throw new Error('Management admission failed')

		const client = createRuntimeManagementClient(authenticated.management)
		const original = await client.config.get(owner)
		if (original.ok === false) throw new Error(original.message)
		const size = 2 * 1024 * 1024
		const attachment = new Blob([new Uint8Array(size).fill(61)], {
			type: 'application/octet-stream',
		})
		const saved = await client.config.patch(
			owner,
			{ set: { attachment } },
			{
				expectedManagedRevision: original.managedRevision,
			},
		)
		if (saved.ok === false) throw new Error(saved.message)
		expect(await client.config.get(owner)).toMatchObject({
			ok: true,
			config: { attachment: expect.any(Blob) },
			managedInput: { attachment: expect.any(Blob) },
			effectiveInput: { attachment: expect.any(Blob) },
		})
		for (const record of [saved.config, saved.managedInput, saved.effectiveInput]) {
			const stored = record?.attachment
			expect(stored).toBeInstanceOf(Blob)
			expect((stored as Blob).size).toBe(size)
			expect(await (stored as Blob).slice(size - 3).text()).toBe('===')
		}
		const dot = await client.config.patch(owner, { remove: [['a.b']], set: { 'a.b': 4 } })
		expect(dot).toMatchObject({ ok: true, managedInput: { 'a.b': 4 } })

		const changed = files
			.get(key)!
			.replace('    config:', '    autoStart: true\n    config:')
			.replace('count: 1', 'count: 5')
		files.set(key, changed)
		const preview = await client.deployment.previewPendingDeployment()
		expect(preview).toMatchObject({
			policy: ['autoStart'],
			policyChanges: [{ path: ['pluginNodes', reference, 'autoStart'], after: true }],
			configs: [{ owner, paths: [['count']] }],
		})
		if (!preview) throw new Error('Expected pending deployment')
		files.set(key, changed + '\n# later revision\n')
		expect(await client.deployment.reload(preview.revision)).toMatchObject({
			ok: false,
			code: 'deployment_revision_conflict',
			document: { state: 'pending-policy' },
		})
		await using script = createScriptScope({ ctx: host.ctx })
		const latest = await script.sdk.deployment.previewPendingDeployment()
		if (!latest) throw new Error('Expected newer pending deployment')
		expect(await client.deployment.reload(latest.revision)).toMatchObject({
			ok: true,
			value: {
				document: { state: 'confirmed' },
				policyChanged: true,
				changedNodes: [owner],
				applications: [{ owner, application: 'deferred' }],
				report: { policyRevision: expect.any(Number) },
			},
		})
		expect(await script.sdk.deployment.status()).toMatchObject({ document: { state: 'confirmed' } })
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
}, 25_000)
