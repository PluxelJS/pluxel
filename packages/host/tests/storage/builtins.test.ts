import * as nativeFs from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createScriptScope } from '@pluxel/agent-sdk/host'
import { BasePlugin, PLUXEL_SPEC, Plugin, parsePluginNodeAddress } from '@pluxel/core'
import type { HostDocumentStorage } from '@pluxel/core/host'
import { Passthrough } from '@pluxel/core/fs'
import { requireFs, requireHostDocuments, requireStateHost } from '@pluxel/core/internal'
import { afterEach, describe, expect, it } from 'vitest'
import * as v from 'valibot'
import { requireHostPolicyStore } from '../../src/install'
import { plugin, createHost } from '../../src/index'

const configuredSchema = v.object({ value: v.optional(v.string(), 'startup') })

@Plugin()
class Configured extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { config: configuredSchema } as const
	readonly config = this.$use.config(configuredSchema)
}

@Plugin()
class DurableFiles extends BasePlugin {
	async write() {
		const files = await this.ctx.fs({ durable: true, writable: true })
		await files.writeFile('probe.txt', 'persisted before close')
	}

	async read() {
		const files = await this.ctx.fs({ durable: true, writable: true })
		return files.readFile('probe.txt', 'utf8')
	}
}

const directories: string[] = []

async function temporaryDirectory(): Promise<string> {
	const prefix = await mkdtemp(join(tmpdir(), 'pluxel-builtin-storage-'))
	directories.push(prefix)
	return prefix
}

async function savedDocuments(prefix: string): Promise<readonly (readonly [string, string])[]> {
	return Promise.all(
		['deployment/pluxel.yaml'].map(
			async (name) => [name, await readFile(join(prefix, 'services/host', name), 'utf8')] as const,
		),
	)
}

afterEach(async () => {
	await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('Host built-in storage without Services', () => {
	it('reopens plugin-owned durable files through a new Node Host', async () => {
		const prefix = await temporaryDirectory()
		const options = {
			plugins: [plugin(DurableFiles, { autoStart: true })],
			document: 'session' as const,
			coreConfig: {
				zenfs: {
					mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } },
					durableMounts: ['/'],
				},
			},
		}
		{
			await using host = await createHost(options)
			await host.start()
			await using scope = createScriptScope({ ctx: host.ctx })
			const { instance } = await scope.sdk.plugin(DurableFiles).instance()
			await instance.write()
		}
		{
			await using host = await createHost(options)
			await host.start()
			await using scope = createScriptScope({ ctx: host.ctx })
			const { instance } = await scope.sdk.plugin(DurableFiles).instance()
			await expect(instance.read()).resolves.toBe('persisted before close')
		}
	})

	it('creates built-in documents on explicit writes and reopens them read-only without rewriting them', async () => {
		const prefix = await temporaryDirectory()
		const owner = Configured.nodeAddress()
		const storage = {
			mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } },
			durableMounts: ['/'],
		}
		{
			await using seed = await createHost({
				plugins: [plugin(Configured)],
				coreConfig: { zenfs: storage },
			})
			await seed.start()
			expect(
				await requireHostDocuments(seed.ctx, 'deployment').getText('pluxel.yaml'),
			).toBeUndefined()
			expect(
				await requireHostDocuments(seed.ctx, 'deployment').getText('pluxel.yaml'),
			).toBeUndefined()
			await expect(
				seed.config.patch(owner, { set: { value: 'persisted' } }),
			).resolves.toMatchObject({
				ok: true,
				persistence: { status: 'confirmed', retention: 'declared-durable' },
			})
			await expect(
				seed.policy.patch({ startConcurrency: 2, autoStart: [{ node: owner, autoStart: true }] }),
			).resolves.toMatchObject({
				ok: true,
				persistence: { status: 'confirmed', retention: 'declared-durable' },
			})
		}
		const confirmed = await savedDocuments(prefix)
		{
			await using reopened = await createHost({
				plugins: [plugin(Configured, { config: { value: 'replacement seed' } })],
				document: { readOnly: true },
				config: { mode: 'saved-first' },
				policy: { modes: { autoStart: 'saved-first' } },
				coreConfig: { zenfs: { ...storage, readOnly: true } },
			})
			await reopened.start()
			await expect(reopened.config.get(owner)).resolves.toMatchObject({
				ok: true,
				readonly: true,
				config: { value: 'persisted' },
			})
			await expect(reopened.policy.get()).resolves.toMatchObject({
				ok: true,
				appliedExecution: { startConcurrency: 2 },
				effective: { autoStart: [parsePluginNodeAddress(owner)] },
			})
			await expect(
				reopened.config.patch(owner, { set: { value: 'rejected' } }),
			).resolves.toMatchObject({
				ok: false,
				code: 'mutation_rejected',
			})
			await expect(
				reopened.policy.setAutoStart({ node: owner, autoStart: false }),
			).resolves.toMatchObject({
				ok: false,
				code: 'mutation_rejected',
			})
			expect(requireHostPolicyStore(reopened.ctx).snapshot().autoStart).toEqual([
				parsePluginNodeAddress(owner),
			])
		}
		expect(await savedDocuments(prefix)).toEqual(confirmed)
	})

	it('keeps readonly startup seeds without creating missing built-in documents', async () => {
		const prefix = await temporaryDirectory()
		const owner = Configured.nodeAddress()
		const host = await createHost({
			plugins: [
				plugin(Configured, {
					autoStart: true,
					config: { value: 'readonly seed' },
				}),
			],
			document: { readOnly: true },

			coreConfig: {
				zenfs: {
					mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } },
					readOnly: true,
					durableMounts: ['/'],
				},
			},
		})
		try {
			await expect(host.config.get(owner)).resolves.toMatchObject({
				ok: true,
				readonly: true,
				config: { value: 'readonly seed' },
			})
			expect(requireHostPolicyStore(host.ctx).snapshot().autoStart).toEqual([
				parsePluginNodeAddress(owner),
			])
			expect(
				await requireHostDocuments(host.ctx, 'deployment').getText('pluxel.yaml'),
			).toBeUndefined()
			expect(
				await requireHostDocuments(host.ctx, 'deployment').getText('pluxel.yaml'),
			).toBeUndefined()
		} finally {
			await host.close()
		}
		expect(await readdir(prefix)).toEqual([])
	})

	it('keeps explicitly selected memory domains out of the configured durable filesystem', async () => {
		const prefix = await temporaryDirectory()
		const owner = Configured.nodeAddress()
		const host = await createHost({
			plugins: [plugin(Configured)],
			coreConfig: {
				zenfs: {
					mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } },
					durableMounts: ['/'],
				},
			},
			document: 'session',
		})
		try {
			await host.start()
			await expect(
				host.config.patch(owner, { set: { value: 'temporary' } }),
			).resolves.toMatchObject({
				ok: true,
				persistence: { status: 'confirmed' },
			})
			await expect(
				host.policy.setAutoStart({ node: owner, autoStart: true }),
			).resolves.toMatchObject({ ok: true })
			expect(requireStateHost(host.ctx).status()).toEqual([])
		} finally {
			await host.close()
		}
		expect(await readdir(prefix)).toEqual([])
	})

	it('resolves document factories before IO and prepares the shared filesystem once', async () => {
		const prefix = join(await temporaryDirectory(), 'data')
		await mkdir(prefix, { recursive: true })
		const calls: string[] = []
		const backend = {
			...Passthrough,
			create(options: Parameters<typeof Passthrough.create>[0]) {
				calls.push('open')
				return Passthrough.create(options)
			},
		}
		const host = await createHost({
			plugins: [],
			coreConfig: {
				zenfs: { mounts: { '/': { backend, fs: nativeFs, prefix } }, durableMounts: ['/'] },
			},
			document: {
				storage(root) {
					calls.push('config factory')
					return requireHostDocuments(root, 'deployment')
				},
			},
		})
		try {
			expect(calls.slice(0, 3)).toEqual(['config factory', 'open'])
			expect(calls.filter((call) => call === 'open')).toHaveLength(1)
			await Promise.all([requireFs(host.ctx).ready(), requireFs(host.ctx).ready()])
			expect(calls.filter((call) => call === 'open')).toHaveLength(1)
		} finally {
			await host.close()
		}
	})

	it('shares a failed preparation, never retries it, and closes the failed Host root', async () => {
		const prefix = await temporaryDirectory()
		const failure = Object.assign(new Error('native backend unavailable'), { code: 'EACCES' })
		let attempts = 0
		let filesystem!: ReturnType<typeof requireFs>
		const backend = {
			...Passthrough,
			create() {
				attempts++
				throw failure
			},
		}
		await expect(
			createHost({
				plugins: [],
				coreConfig: {
					zenfs: { mounts: { '/': { backend, fs: nativeFs, prefix } }, durableMounts: ['/'] },
				},
				document: {
					storage(root) {
						filesystem = requireFs(root)
						return requireHostDocuments(root, 'deployment')
					},
				},
			}),
		).rejects.toBe(failure)
		await expect(filesystem.ready()).rejects.toMatchObject({ code: 'EBADF' })
		expect(attempts).toBe(1)
	})

	it('closes built-in documents after corrupt config rejects startup and preserves their bytes', async () => {
		const prefix = await temporaryDirectory()
		const coreConfig = {
			zenfs: {
				mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } },
				durableMounts: ['/'],
			},
		}
		const original = '{broken'
		const seed = await createHost({ coreConfig })
		try {
			await requireHostDocuments(seed.ctx, 'deployment').put('pluxel.yaml', original)
		} finally {
			await seed.close()
		}
		const before = await savedDocuments(prefix)
		let filesystem!: ReturnType<typeof requireFs>
		let documents!: HostDocumentStorage
		await expect(
			createHost({
				coreConfig,
				document: {
					storage(root) {
						filesystem = requireFs(root)
						documents = requireHostDocuments(root, 'deployment')
						return documents
					},
				},
			}),
		).rejects.toMatchObject({
			message: expect.stringContaining('Cannot load pluxel.yaml'),
			cause: expect.any(Error),
		})
		await expect(filesystem.ready()).rejects.toMatchObject({ code: 'EBADF' })
		expect(() => documents.getText('pluxel.yaml')).toThrow(
			expect.objectContaining({ code: 'EBADF' }),
		)
		expect(await savedDocuments(prefix)).toEqual(before)
	})
})
