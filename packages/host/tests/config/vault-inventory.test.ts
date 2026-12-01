import { BasePlugin, Plugin, formatPluginNodeReference } from '@pluxel/core'
import { Passthrough } from '@pluxel/core/fs'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { requirePluginService, requireVaultHost } from '@pluxel/core/internal'
import { expect, it } from 'vitest'
import * as v from 'valibot'
import { createHost } from '../../src/index'
import { parseDeploymentDocument } from '../../src/deployment-document'
import { createDocumentStorage } from '../support/document-storage'

@Plugin()
class Bot extends BasePlugin {
	readonly config = this.configs.use(v.object({ enabled: v.boolean() }))
	addCredential(namespace: string, key: string) {
		return this.ctx.vault.kv({ namespace }).set(key, 'private')
	}
}

it('publishes only present authorized names and preserves the raw deployment and managed revision', async () => {
	const owner = Bot.nodeAddress()
	const ref = formatPluginNodeReference(owner)
	const storage = createDocumentStorage()
	const initial = `version: 1\npluginNodes:\n  '${ref}':\n    config:\n      enabled: false # offline operator choice\n`
	storage.documents.set('pluxel.yaml', initial)
	await using host = await createHost({
		document: { storage: () => storage },
		plugins: [{ plugin: Bot }],
		vaultBindings: [
			{ owner, key: 'missing', source: 'env', value: undefined },
			{ owner, key: 'active', source: 'env', value: 'test-secret' },
		],
		vaultInventory: [{ owner, kv: true }],
	})
	await host.start()
	const before = await host.config.get(owner)
	await host.vaultInventory!.refresh()
	const output = storage.documents.get('pluxel.yaml')!
	expect(output).toContain(initial.trimEnd())
	expect(output).not.toContain('test-secret')
	expect(parseDeploymentDocument(output).vaultInventory).toMatchObject([
		{ owner: ref, kv: ['active'] },
	])
	expect(await host.config.get(owner)).toMatchObject({
		managedRevision: before.ok && before.managedRevision,
	})
	await host.vaultInventory!.refresh()
	expect(storage.documents.get('pluxel.yaml')).toBe(output)
	const timestamp = parseDeploymentDocument(output).vaultInventory![0]!.observedAt
	const malformed = output.replace(timestamp, 'undated')
	await storage.put('pluxel.yaml', malformed)
	await expect(host.vaultInventory!.refresh()).rejects.toThrow(/vaultInventory\.0\.observedAt/)
	expect(await storage.getText('pluxel.yaml')).toBe(malformed)
})

it('finishes unlock separately from publishing the generated names', async () => {
	const owner = Bot.nodeAddress()
	const storage = createDocumentStorage()
	await using host = await createHost({
		plugins: [],
		document: { storage: () => storage },
		coreConfig: { vault: { backend: 'encrypted' } },
		vaultInventory: [{ owner, kv: true, blobs: true }],
	})
	await requireVaultHost(host.ctx).admin.unlock()
	await expect.poll(() => host.vaultInventory?.status().state).toBe('published')
	expect(
		parseDeploymentDocument(storage.documents.get('pluxel.yaml')!).vaultInventory,
	).toMatchObject([{ kv: [], blobs: [] }])
})

it('repairs an edited inventory only after applying valid business edits and preserves a pending policy or rejected file', async () => {
	const owner = Bot.nodeAddress()
	const reference = formatPluginNodeReference(owner)
	const storage = createDocumentStorage()
	const key = 'pluxel.yaml'
	await storage.put(
		key,
		`version: 1\npluginNodes:\n  '${reference}':\n    config:\n      enabled: false # offline intent\n`,
	)
	await using host = await createHost({
		plugins: [{ plugin: Bot }],
		document: { storage: () => storage },
		vaultBindings: [{ owner, key: 'active', source: 'env', value: 'secret' }],
		vaultInventory: [{ owner, kv: true }],
	})
	const inventory = host.vaultInventory!
	await inventory.refresh()
	const initial = storage.documents.get(key)!
	const edited = initial.replace('enabled: false', 'enabled: true').replace('active', 'invented')
	expect(edited).not.toBe(initial)
	await storage.put(key, edited)
	await inventory.refresh()
	const repaired = storage.documents.get(key)!
	expect(repaired).toContain('enabled: true # offline intent')
	expect(parseDeploymentDocument(repaired).vaultInventory).toMatchObject([{ kv: ['active'] }])
	expect(await host.config.get(owner)).toMatchObject({ config: { enabled: true } })

	const mixed = repaired.replace('    config:', '    autoStart: true\n    config:')
	await storage.put(key, mixed)
	await expect(inventory.refresh()).rejects.toThrow(/changed|pending/)
	expect(inventory.status()).toMatchObject({ state: 'failed' })
	expect(host.config.status().document.state).toBe('pending-policy')
	expect(storage.documents.get(key)).toBe(mixed)

	const invalid = repaired.replace('enabled: true', 'enabled: []')
	await storage.put(key, invalid)
	await expect(inventory.refresh()).rejects.toThrow(/schema/)
	expect(host.config.status().document.state).toBe('rejected')
	expect(storage.documents.get(key)).toBe(invalid)
})

it('can withdraw previously published scopes and never replaces a read-only or oversized document', async () => {
	const owner = Bot.nodeAddress()
	const storage = createDocumentStorage()
	const key = 'pluxel.yaml'
	const previous = `version: 1\nvaultInventory:\n  - owner: '${formatPluginNodeReference(owner)}'\n    observedAt: '2026-01-01T00:00:00Z'\n    kv: [old-name]\n`
	await storage.put(key, previous)
	{
		await using host = await createHost({
			plugins: [],
			document: { readOnly: true, storage: () => storage },
			vaultInventory: [],
		})
		await expect(host.vaultInventory!.refresh()).rejects.toThrow(/readonly|read-only/i)
		expect(host.vaultInventory!.status().state).toBe('failed')
		expect(await storage.getText(key)).toBe(previous)
	}
	{
		await using host = await createHost({
			plugins: [],
			document: { storage: () => storage },
			vaultInventory: [],
		})
		await host.vaultInventory!.refresh()
		expect(parseDeploymentDocument(storage.documents.get(key)!).vaultInventory).toEqual([])
	}
	const full = 'version: 1\n#'.padEnd(8 * 1024 * 1024 - 1, 'x') + '\n'
	await storage.put(key, full)
	await using host = await createHost({
		plugins: [],
		document: { storage: () => storage },
		vaultInventory: [{ owner, kv: true }],
	})
	await expect(host.vaultInventory!.refresh()).rejects.toThrow(
		/Vault inventory for 1 scope.*Bot.*8388608/,
	)
	expect(await storage.getText(key)).toBe(full)
})

it('rejects invalid namespace declarations before reading storage', async () => {
	const owner = Bot.nodeAddress()
	let reads = 0
	await expect(
		createHost({
			plugins: [],
			vaultInventory: [{ owner, namespace: '\0', kv: true }],
			document: {
				storage: () => {
					reads++
					return createDocumentStorage()
				},
			},
		}),
	).rejects.toThrow(/Invalid Vault record key/)
	expect(reads).toBe(0)
})

it('keeps the entire last published inventory if the second authorized namespace cannot be opened', async () => {
	await using disk = await createDiskFixture()
	const storage = createDocumentStorage()
	const owner = Bot.nodeAddress()
	const options = {
		plugins: [{ plugin: Bot, autoStart: true, config: { enabled: true } }],
		document: { storage: () => storage },
		coreConfig: {
			zenfs: { mounts: { '/': { backend: Passthrough, fs: disk.fs, prefix: disk.path } } },
			vault: { backend: 'encrypted' },
		},
		vaultInventory: ['one', 'two'].map((namespace) => ({ owner, namespace, kv: true })),
	} as const
	const scopesPath = disk.getPath('services/vault/mount/kv')
	let brokenFile: string
	{
		await using writer = await createHost(options)
		await writer.start()
		const plugin = requirePluginService(writer.ctx).getInstance(owner) as Bot
		await plugin.addCredential('one', 'first')
		const [first] = await disk.fsp.readdir(scopesPath)
		await plugin.addCredential('two', 'second')
		const names = await disk.fsp.readdir(scopesPath)
		const second = names.find((name) => name !== first)
		expect(second).toBeDefined()
		brokenFile = disk.getPath(`services/vault/mount/kv/${second}/state.enc`)
		await writer.vaultInventory!.refresh()
		await plugin.addCredential('one', 'later')
	}
	const before = storage.documents.get('pluxel.yaml')!
	expect(parseDeploymentDocument(before).vaultInventory).toMatchObject([
		{ kv: ['first'] },
		{ kv: ['second'] },
	])
	await disk.fsp.writeFile(brokenFile, 'corrupted snapshot')
	await using reader = await createHost(options)
	await expect(reader.vaultInventory!.refresh()).rejects.toThrow(/Cannot enumerate.*two/)
	expect(reader.vaultInventory!.status()).toMatchObject({
		state: 'failed',
		message: expect.stringContaining('two'),
	})
	expect(await storage.getText('pluxel.yaml')).toBe(before)
})

it.each([
	[{ owner: 'unknown' }, 'vaultInventory.0.owner'],
	[{ namespace: '\0' }, 'vaultInventory.0.namespace'],
	[{ kv: ['duplicate', 'duplicate'] }, 'vaultInventory.0.kv.1'],
	[{ blobs: [17] }, 'vaultInventory.0.blobs.0'],
	[{ value: 'not inventory metadata' }, 'vaultInventory.0.value'],
] as const)('points offline validation at a malformed inventory field', (extra, path) => {
	const row = {
		owner: formatPluginNodeReference(Bot.nodeAddress()),
		observedAt: '2026-12-01T00:00:00Z',
		kv: [] as string[],
		...extra,
	}
	expect(() =>
		parseDeploymentDocument(JSON.stringify({ version: 1, vaultInventory: [row] })),
	).toThrow(path)
})
