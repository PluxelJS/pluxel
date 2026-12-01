import { BasePlugin, Plugin, formatPluginNodeReference } from '@pluxel/core'
import { requireVaultHost } from '@pluxel/core/internal'
import { expect, it } from 'vitest'
import * as v from 'valibot'
import { createHost } from '../../src/index'
import { parseDeploymentDocument } from '../../src/deployment-document'
import { createDocumentStorage } from '../support/document-storage'

@Plugin()
class Bot extends BasePlugin {
	readonly config = this.configs.use(v.object({ enabled: v.boolean() }))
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
