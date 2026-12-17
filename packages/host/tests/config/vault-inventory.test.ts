import { BasePlugin, PLUXEL_SPEC, Plugin, formatPluginNodeReference } from '@pluxel/core'
import { Passthrough } from '@pluxel/core/fs'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { requireFs, requirePluginService, requireVaultHost } from '@pluxel/core/internal'
import { expect, it, vi } from 'vitest'
import * as v from 'valibot'
import { plugin as declarePlugin, createHost, inlineSecret } from '../../src/index'
import { parseDeploymentDocument } from '../../src/deployment-document'
import { VAULT_INVENTORY_FILENAME as INVENTORY } from '../../src/vault-inventory'
import { createDocumentStorage } from '../support/document-storage'

const BotConfig = v.object({ enabled: v.boolean() })

@Plugin()
class Bot extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { config: BotConfig } as const
	readonly config = this.$use.config(BotConfig)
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
		plugins: [declarePlugin(Bot, { vault: { active: inlineSecret('test-secret') } })],
		vaultInventory: [{ owner, kv: true }],
	})
	await host.start()
	const before = await host.config.get(owner)
	await host.vaultInventory!.refresh()
	const output = storage.documents.get(INVENTORY)!
	expect(storage.documents.get('pluxel.yaml')).toBe(initial)
	expect(output).not.toContain('test-secret')
	expect(JSON.parse(output)).toMatchObject({
		version: 1,
		entries: [{ owner: ref, kv: ['active'] }],
	})
	expect(await host.config.get(owner)).toMatchObject({
		managedRevision: before.ok && before.managedRevision,
	})
	await host.vaultInventory!.refresh()
	expect(storage.documents.get(INVENTORY)).toBe(output)
})

it('authenticates each encrypted blob name once per refresh at a full metadata page', async () => {
	const owner = Bot.nodeAddress()
	const storage = createDocumentStorage()
	await using host = await createHost({
		plugins: [],
		document: { storage: () => storage },
		coreConfig: { vault: { backend: 'encrypted' } },
		vaultInventory: [{ owner, blobs: true }],
	})
	const vault = requireVaultHost(host.ctx)
	await vault.admin.unlock()
	const inventory = host.vaultInventory!
	await inventory.refresh()
	const blobs = vault.forScope({ owner }).blobs()
	const names = Array.from({ length: 1000 }, (_, index) => `blob-${String(index).padStart(4, '0')}`)
	for (const name of names) await blobs.open(name).writeBytes(Uint8Array.of(1))
	const fs = await requireFs(host.ctx).directory('services/vault')
	const reads = vi.spyOn(fs, 'open')
	try {
		await inventory.refresh()
		expect(JSON.parse(storage.documents.get(INVENTORY)!).entries[0].blobs).toEqual(names)
		expect(reads.mock.calls.filter(([path]) => String(path).endsWith('.blob'))).toHaveLength(
			names.length,
		)
		await blobs.open(names[0]!).delete()
		await inventory.refresh()
		expect(JSON.parse(storage.documents.get(INVENTORY)!).entries[0].blobs).toEqual(names.slice(1))
	} finally {
		reads.mockRestore()
	}
}, 30_000)

it('stops reading blob headers when the inventory observation is cancelled', async () => {
	const owner = Bot.nodeAddress()
	await using host = await createHost({
		plugins: [],
		document: 'session',
		coreConfig: { vault: { backend: 'encrypted' } },
	})
	const vault = requireVaultHost(host.ctx)
	const blobs = vault.forScope({ owner }).blobs()
	for (const name of ['one', 'two']) await blobs.open(name).writeText(name)
	const fs = await requireFs(host.ctx).directory('services/vault')
	const open = fs.open
	const cancel = new AbortController()
	const reason = new Error('Inventory observation ended')
	let headers = 0
	const reads = vi.spyOn(fs, 'open').mockImplementation(async function (
		this: ThisParameterType<typeof open>,
		...args
	) {
		const handle = await open.apply(this, args)
		if (String(args[0]).endsWith('.blob')) {
			headers++
			cancel.abort(reason)
		}
		return handle
	})
	try {
		await expect(vault.inventory({ owner, blobs: true }, cancel.signal)).rejects.toBe(reason)
		expect(headers).toBe(1)
	} finally {
		reads.mockRestore()
	}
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
	expect(JSON.parse(storage.documents.get(INVENTORY)!)).toMatchObject({
		entries: [{ kv: [], blobs: [] }],
	})
})

it('publishes independently of pending policy or invalid deployment text', async () => {
	const owner = Bot.nodeAddress()
	const reference = formatPluginNodeReference(owner)
	const storage = createDocumentStorage()
	const key = 'pluxel.yaml'
	const initial = `version: 1\npluginNodes:\n  '${reference}':\n    config:\n      enabled: false # offline intent\n`
	await storage.put(key, initial)
	await using host = await createHost({
		plugins: [declarePlugin(Bot, { vault: { active: inlineSecret('secret') } })],
		document: { storage: () => storage },
		vaultInventory: [{ owner, kv: true }],
	})
	const inventory = host.vaultInventory!
	for (const text of [
		initial.replace('    config:', '    autoStart: true\n    config:'),
		'version: [invalid\n',
		'version: 1\n#'.padEnd(8 * 1024 * 1024 - 1, 'x') + '\n',
	]) {
		await storage.put(key, text)
		await storage.put(INVENTORY, '{damaged')
		await inventory.refresh()
		expect(JSON.parse(storage.documents.get(INVENTORY)!)).toMatchObject({
			entries: [{ kv: ['active'] }],
		})
		expect(storage.documents.get(key)).toBe(text)
	}
})

it('honors read-only storage and withdraws previously published scopes', async () => {
	const storage = createDocumentStorage()
	const previous = '{"version":1,"entries":[{"kv":["old-name"]}]}'
	await storage.put(INVENTORY, previous)
	{
		await using host = await createHost({
			plugins: [],
			document: { readOnly: true, storage: () => storage },
			vaultInventory: [],
		})
		await expect(host.vaultInventory!.refresh()).rejects.toThrow(/requires writable/)
		expect(host.vaultInventory!.status().state).toBe('failed')
		expect(await storage.getText(INVENTORY)).toBe(previous)
	}
	{
		await using host = await createHost({
			plugins: [],
			document: { storage: () => storage },
			vaultInventory: [],
		})
		await host.vaultInventory!.refresh()
		expect(JSON.parse(storage.documents.get(INVENTORY)!)).toMatchObject({ entries: [] })
	}
})

it('waits for a new observation when refresh is requested after an in-flight enumeration', async () => {
	const owner = Bot.nodeAddress()
	const storage = createDocumentStorage()
	const initialWrite = Promise.withResolvers<void>()
	const resumeWrite = Promise.withResolvers<void>()
	const put = storage.put
	let pause = true
	storage.put = async (key, text) => {
		if (key === INVENTORY && pause) {
			pause = false
			initialWrite.resolve()
			await resumeWrite.promise
		}
		await put(key, text)
	}
	await using host = await createHost({
		plugins: [declarePlugin(Bot, { autoStart: true, config: { enabled: true } })],
		document: { storage: () => storage },
		coreConfig: { vault: { backend: 'encrypted' } },
		vaultInventory: [{ owner, namespace: 'work', kv: true }],
	})
	await host.start()
	const first = host.vaultInventory!.refresh()
	await initialWrite.promise
	try {
		const bot = requirePluginService(host.ctx).getInstance(owner) as Bot
		await bot.addCredential('work', 'new-key')
		const fresh = host.vaultInventory!.refresh()
		resumeWrite.resolve()
		await fresh
		expect(JSON.parse(storage.documents.get(INVENTORY)!)).toMatchObject({
			entries: [{ kv: ['new-key'] }],
		})
	} finally {
		resumeWrite.resolve()
		await first
	}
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
		plugins: [declarePlugin(Bot, { autoStart: true, config: { enabled: true } })],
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
	const before = storage.documents.get(INVENTORY)!
	expect(JSON.parse(before)).toMatchObject({ entries: [{ kv: ['first'] }, { kv: ['second'] }] })
	await disk.fsp.writeFile(brokenFile, 'corrupted snapshot')
	await using reader = await createHost(options)
	await expect(reader.vaultInventory!.refresh()).rejects.toThrow(/Cannot enumerate.*two/)
	expect(reader.vaultInventory!.status()).toMatchObject({
		state: 'failed',
		message: expect.stringContaining('two'),
	})
	expect(await storage.getText(INVENTORY)).toBe(before)
})

it('reports obsolete embedded inventory at its deployment field', () => {
	expect(() => parseDeploymentDocument('version: 1\nvaultInventory: []\n')).toThrow(
		/vaultInventory/,
	)
})
