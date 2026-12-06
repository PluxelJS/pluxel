import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { requirePluginService, requireVaultHost } from '@pluxel/core/internal'
import { createHost } from '@pluxel/host'
import { elysia } from '@pluxel/services/elysia'
import { listenElysia } from '@pluxel/services/elysia/node'
import { createRuntimeManagementClient } from '@pluxel/services/management/client'
import {
	createRuntimeSessionClient,
	readRuntimeAuthenticationStep,
} from '@pluxel/services/management/session'
import { expect, it } from 'vitest'
import { managementAccess } from '../../src/management/access'
import { managementHttp } from '../../src/management/http'
import { management } from '../../src/management/service'
import { ScriptCliAuthentication, SCRIPT_TEST_PASSWORD } from './fixtures/script-cli-auth'
import { createManagementTls } from './fixtures/management-tls'

it('provisions a plugin credential and returns selected Vault metadata over headless Management', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'pluxel-vault-metadata-'))
	try {
		const { address, tls, socket } = await createManagementTls(directory)
		const owner = ScriptCliAuthentication.nodeAddress()
		const namespace = 'chat'
		const secret = 'present-value-never-on-the-wire'
		const blobSecret = 'blob-value-never-on-the-wire'
		await using host = await createHost({
			plugins: [{ plugin: ScriptCliAuthentication }],
			services: [elysia(), managementAccess(), management(), managementHttp()],
			document: false,
			coreConfig: { vault: { backend: 'encrypted' } },
			vaultBindings: [
				{ owner, namespace, key: 'missing-token', source: 'env', value: undefined },
				{ owner, namespace, key: 'token', source: 'env', value: secret },
				{ owner, key: 'other-namespace-name', source: 'env', value: secret },
			],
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
		const plugin = requirePluginService(host.ctx).getInstance(owner)!
		await plugin.ctx.vault.blobs({ namespace }).open('certificate').writeText(blobSecret)
		const kv = [
			{ key: 'missing-token', exists: false, revision: 1, source: 'env', writable: false },
			{ key: 'token', exists: true, revision: 1, source: 'env', writable: false },
		]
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
			{ owner: wireOwner, namespace, kvCount: 2, blobCount: 1, active: true },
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
		expect(await plugin.ctx.vault.kv({ namespace }).get('replacement')).toMatchObject({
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
		const stored = await plugin.ctx.vault.blobs({ namespace }).open('large').readBytes()
		expect(stored?.length).toBe(payload.length)
		expect(
			await vault.metadata({ owner, namespace, blobs: true }, { after: 'certificate', limit: 1 }),
		).toEqual({ blobs: ['large'] })
		await vault.provision({ owner, namespace, key: 'replacement', kind: 'kv', action: 'delete' })
		expect(await plugin.ctx.vault.kv({ namespace }).get('replacement')).toMatchObject({
			exists: false,
		})
		const wire = received.join('\n')
		expect(wire).toContain('missing-token')
		expect(wire).toContain('certificate')
		for (const undisclosed of [secret, blobSecret, replacement, 'other-namespace-name'])
			expect(wire).not.toContain(undisclosed)
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})
