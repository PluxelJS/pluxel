import {
	formatPluginNodeReference,
	BasePlugin,
	PLUXEL_SPEC,
	Plugin,
	type PluginInit,
} from '@pluxel/core'
import { Passthrough } from '@pluxel/core/fs'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as v from 'valibot'
import { plugin, createHost, defineHostService } from '../../src/index'
import { resolveHostApplication } from '../../src/internal'
import { createResolvedHost } from '../../src/host'
import { createDocumentStorage } from '../support/document-storage'

const applied: string[] = []
const FileConfiguredSchema = v.object({ value: v.optional(v.string(), 'default') })

@Plugin()
class FileConfigured extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { config: FileConfiguredSchema } as const
	readonly config = this.$use.config(FileConfiguredSchema)

	init(init: PluginInit) {
		init.onConfigUpdate(this.config, ({ desired }) => {
			applied.push(desired.value)
		})
	}
}

it('reloads shared config files into running Hosts without rewriting external content', async () => {
	await using fixture = await createDiskFixture({})
	const owner = FileConfigured.nodeAddress()
	const options = {
		plugins: [plugin(FileConfigured, { config: { value: 'base' } })],
		config: { mode: 'saved-first' },
		coreConfig: {
			zenfs: { mounts: { '/': { backend: Passthrough, fs: fixture.fs, prefix: fixture.path } } },
		},
	} as const
	await using first = await createHost(options)
	await using second = await createHost(options)
	await Promise.all([first.start(), second.start()])
	await Promise.all([first.startNode(owner), second.startNode(owner)])
	applied.length = 0
	await expect(first.config.patch(owner, { set: { value: 'first' } })).resolves.toMatchObject({
		ok: true,
		application: 'applied',
	})
	await expect
		.poll(() => second.config.get(owner), { timeout: 3000 })
		.toMatchObject({ ok: true, application: 'applied', config: { value: 'first' } })
	expect(applied).toEqual(['first', 'first'])
	await second.config.patch(owner, { set: { value: 'second' } })
	await expect
		.poll(() => first.config.get(owner), { timeout: 3000 })
		.toMatchObject({ config: { value: 'second' } })

	const file = fixture.getPath('services/host/deployment/pluxel.yaml')
	const replace = async (value: unknown) => {
		const text = JSON.stringify({
			version: 1,
			pluginNodes: { [formatPluginNodeReference(owner)]: { config: { value } } },
		})
		await fixture.fsp.writeFile(`${file}.external`, text)
		await fixture.fsp.rename(`${file}.external`, file)
		return text
	}
	const expectApplied = (value: string) => {
		const entry = { ok: true, application: 'applied', config: { value } }
		return expect
			.poll(() => Promise.all([first.config.get(owner), second.config.get(owner)]), {
				timeout: 3000,
			})
			.toMatchObject([entry, entry])
	}
	const text = await replace('editor')
	const before = await fixture.fsp.stat(file)
	await expectApplied('editor')
	expect(await fixture.fsp.readFile(file, 'utf8')).toBe(text)
	const after = await fixture.fsp.stat(file)
	expect(after.mtimeMs).toBe(before.mtimeMs)
	expect(applied.filter((value) => value === 'editor')).toHaveLength(2)

	const errors = [vi.spyOn(first.ctx.logger, 'error'), vi.spyOn(second.ctx.logger, 'error')]
	onTestFinished(() => {
		for (const error of errors) error.mockRestore()
	})
	const changesBeforeRejection = [...applied]
	const invalid = await replace(123)
	for (const error of errors) {
		await expect
			.poll(() => error.mock.calls, { timeout: 3000 })
			.toContainEqual([
				'ConfigService external reload failed',
				{
					error: expect.objectContaining({
						message: expect.stringContaining('Plugin config schema'),
					}),
				},
			])
	}
	await expectApplied('editor')
	expect(applied).toEqual(changesBeforeRejection)
	expect(await fixture.fsp.readFile(file, 'utf8')).toBe(invalid)
	const repaired = await replace('repaired')
	await expectApplied('repaired')

	// The filesystem can reject at stat time, before delivering any bytes to the YAML reader.
	await fixture.fsp.writeFile(`${file}.external`, 'x'.repeat(8 * 1024 * 1024 + 1))
	await fixture.fsp.rename(`${file}.external`, file)
	for (const host of [first, second]) {
		await expect
			.poll(() => host.deployment.status().document, { timeout: 3000 })
			.toMatchObject({
				state: 'rejected',
				error: expect.stringContaining('UTF-8 bytes'),
			})
	}
	await fixture.fsp.writeFile(file, repaired)
	for (const host of [first, second]) {
		await expect
			.poll(() => host.deployment.status().document.state, { timeout: 3000 })
			.toBe('confirmed')
	}
	await expectApplied('repaired')

	await fixture.fsp.rm(file)
	await expectApplied('base')
	await expect(fixture.fsp.stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('applies shared file updates in a Host with a readonly filesystem and config policy', async () => {
	await using fixture = await createDiskFixture({})
	const owner = FileConfigured.nodeAddress()
	const storage = {
		mounts: { '/': { backend: Passthrough, fs: fixture.fs, prefix: fixture.path } },
	}
	const options = { plugins: [plugin(FileConfigured)] } as const
	await using writer = await createHost({ ...options, coreConfig: { zenfs: storage } })
	await using reader = await createHost({
		...options,
		coreConfig: { zenfs: { ...storage, readOnly: true } },
		document: { readOnly: true },
	})
	await writer.start()
	await reader.start()
	await reader.startNode(owner)
	await writer.config.patch(owner, { set: { value: 'shared' } })
	await expect
		.poll(() => reader.config.get(owner), { timeout: 3000 })
		.toMatchObject({
			ok: true,
			readonly: true,
			application: 'applied',
			config: { value: 'shared' },
		})
	await expect(reader.config.patch(owner, { set: { value: 'forbidden' } })).resolves.toMatchObject({
		ok: false,
		code: 'mutation_rejected',
	})
})

it('picks up the last external write between initial read and watcher attachment', async () => {
	const owner = FileConfigured.nodeAddress()
	const disk = createDocumentStorage()
	let unsubscribed = false
	const storage = {
		...disk,
		subscribe() {
			return () => {
				unsubscribed = true
			}
		},
	}
	await using host = await createHost({
		plugins: [plugin(FileConfigured)],
		document: { storage: () => storage },

		services: [
			defineHostService({
				name: 'external-writer',
				provides: [],
				async prepare() {
					await disk.put(
						'pluxel.yaml',
						JSON.stringify({
							version: 1,
							pluginNodes: {
								[formatPluginNodeReference(owner)]: { config: { value: 'new external value' } },
							},
						}),
					)
				},
			}),
		],
	})
	await expect(host.config.get(owner)).resolves.toMatchObject({
		config: { value: 'new external value' },
	})
	await host.close()
	expect(unsubscribed).toBe(true)
})

it('observes the startup schema until the first catalog commit, then follows the current catalog', async () => {
	const storage = createDocumentStorage()
	let notify!: () => void
	storage.subscribe = (listener) => {
		notify = listener
		return () => {}
	}
	const write = async (value: number) => {
		await storage.put(
			'pluxel.yaml',
			JSON.stringify({
				version: 1,
				pluginNodes: {
					[formatPluginNodeReference(FileConfigured.nodeAddress())]: { config: { value } },
				},
			}),
		)
		notify()
	}
	const declaration = await resolveHostApplication(
		() => ({
			plugins: [plugin(FileConfigured)],
			document: { storage: () => storage },
		}),
		{ root: process.cwd(), mode: 'test', env: {}, bindings: {} },
	)
	const input = Proxy.revocable(declaration, {})
	await using host = await createResolvedHost(input.proxy)
	input.revoke()
	await write(1)
	await expect
		.poll(() => host.deployment.status().document)
		.toMatchObject({
			state: 'rejected',
			error: expect.stringContaining('Plugin config schema'),
		})
	expect(host.catalog().revision).toBe(0)
	await host.start()
	await host.updateCatalog([])
	expect(host.catalog().entries).toHaveLength(0)
	await write(2)
	await expect.poll(() => host.deployment.status().document.state).toBe('confirmed')
})
