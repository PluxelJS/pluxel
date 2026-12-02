import { BasePlugin, Plugin, formatPluginNodeReference } from '@pluxel/core'
import * as v from 'valibot'
import { installRootService } from '@pluxel/core/host'
import { expect, it } from 'vitest'
import { createHost, defineHostService } from '../../src/index'
import { createDocumentStorage } from '../support/document-storage'
import { parseDeploymentDocument } from '../../src/deployment-document'

@Plugin({ forkable: true })
class ForkOwner extends BasePlugin {}

export abstract class Metadata {}

it('rejects non-fork and malformed addresses without creating nodes or deleting metadata', async () => {
	let metadataRemovals = 0
	const host = await createHost({
		plugins: [
			{
				plugin: ForkOwner,
			},
		],
		services: [
			defineHostService({
				name: 'Metadata',
				provides: [],
				removeNodeMetadata() {
					metadataRemovals++
				},
			}),
		],
	})
	try {
		for (const input of [
			null,
			ForkOwner.nodeAddress(),
			{ ...ForkOwner.nodeAddress('tenant'), forkId: '' },
			{ base: ForkOwner.nodeAddress(), forkId: 'tenant' },
		]) {
			for (const action of [host.forks.ensure, host.forks.remove]) {
				await expect(action(input as never)).resolves.toMatchObject({
					ok: false,
					code: 'invalid_fork_address',
					state: 'unchanged',
				})
			}
		}
		expect(metadataRemovals).toBe(0)
		const status = await host.status()
		expect(status.statuses.every((item) => item.address.variant === 'default')).toBe(true)
	} finally {
		await host.close()
	}
})

it('retains a stopped fork after service metadata cleanup fails and retries before removing its policy', async () => {
	let fail = true
	let attempts = 0
	const host = await createHost({
		plugins: [
			{
				plugin: ForkOwner,
			},
		],
		services: [
			defineHostService({
				name: 'Metadata',
				provides: [installRootService(Metadata, { create: () => ({}) })],
				removeNodeMetadata() {
					attempts++
					if (fail) throw new Error('storage unavailable')
				},
			}),
		],
	})
	try {
		const fork = ForkOwner.nodeAddress('tenant')
		const ensured = await host.forks.ensure(fork)
		expect(ensured.ok).toBe(true)
		await expect(host.forks.remove(fork)).resolves.toMatchObject({
			ok: false,
			code: 'persistence_failed',
			state: 'stopped-retained',
		})
		const status1 = await host.status()
		expect(status1.statuses.some((item) => item.address.variant === 'fork')).toBe(true)
		fail = false
		await expect(host.forks.remove(fork)).resolves.toMatchObject({
			ok: true,
			status: 'removed',
		})
		const status2 = await host.status()
		expect(status2.statuses.some((item) => item.address.variant === 'fork')).toBe(false)
		expect(attempts).toBe(2)
	} finally {
		await host.close()
	}
})

it('rejects declared fork policy writes before stopping or deleting metadata', async () => {
	let metadataRemovals = 0
	const host = await createHost({
		plugins: [
			{
				plugin: ForkOwner,
				forks: {
					tenant: {},
				},
			},
		],
		document: false,
		services: [
			defineHostService({
				name: 'Metadata',
				provides: [],
				removeNodeMetadata() {
					metadataRemovals++
				},
			}),
		],
	})
	try {
		await expect(host.forks.ensure(ForkOwner.nodeAddress('tenant'))).resolves.toMatchObject({
			ok: true,
			report: { persistence: { status: 'unchanged' } },
		})
		await expect(host.forks.remove(ForkOwner.nodeAddress('tenant'))).resolves.toMatchObject({
			ok: false,
			code: 'policy_shadowed',
			state: 'unchanged',
		})
		expect(metadataRemovals).toBe(0)
		const status = await host.status()
		expect(status.statuses.some((item) => item.address.variant === 'fork')).toBe(true)
	} finally {
		await host.close()
	}
})

@Plugin({ forkable: true })
class ConfiguredFork extends BasePlugin {
	config = this.configs.use(v.object({ counter: v.optional(v.number(), 0) }))
}

it('deletes fork intent and config in one write after cleanup and preserves both on conflict', async () => {
	const disk = createDocumentStorage()
	const node = ConfiguredFork.nodeAddress('test')
	const reference = formatPluginNodeReference(node)
	const key = 'pluxel.yaml'
	let cleanup: 'fail' | 'compete' | 'complete' = 'fail'
	let writes = 0
	await using host = await createHost({
		plugins: [{ plugin: ConfiguredFork }],
		document: {
			storage: () => ({
				...disk,
				async put(name, text) {
					writes++
					await disk.put(name, text)
				},
			}),
		},
		services: [
			defineHostService({
				name: 'Metadata',
				provides: [],
				async removeNodeMetadata() {
					if (cleanup === 'fail') throw new Error('no metadata connection')
					if (cleanup === 'compete')
						await disk.put(key, (await disk.getText(key))! + '# edited externally\n')
				},
			}),
		],
	})
	await expect(
		host.forks.ensure(node, { config: { counter: 4 }, autoStart: true }),
	).resolves.toMatchObject({ ok: true })
	const original = (await disk.getText(key))!
	expect(writes).toBe(1)
	await expect(host.forks.remove(node)).resolves.toMatchObject({
		ok: false,
		state: 'stopped-retained',
	})
	expect(await disk.getText(key)).toBe(original)
	cleanup = 'compete'
	await expect(host.forks.remove(node)).resolves.toMatchObject({
		ok: false,
		code: 'revision_conflict',
	})
	expect(await disk.getText(key)).toBe(original + '# edited externally\n')
	expect(writes).toBe(1)
	await host.config.reload()
	cleanup = 'complete'
	await expect(host.forks.remove(node)).resolves.toMatchObject({ ok: true, status: 'removed' })
	expect(writes).toBe(2)
	expect(
		parseDeploymentDocument((await disk.getText(key))!).tree.pluginNodes?.[reference],
	).toBeUndefined()
})
