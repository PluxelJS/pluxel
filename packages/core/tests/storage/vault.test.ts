import { InMemory, Passthrough, type ZenFsConfig } from '@pluxel/core/fs'
import { pluginNodePhysicalKey, requireFs, requireVaultHost } from '@pluxel/core/internal'
import { createCoreContextHost } from '@pluxel/core/host'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as nativeFs from 'node:fs'
import {
	cp,
	mkdtemp,
	readFile,
	rename as renameOnDisk,
	rm,
	unlink,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { plugin as declarePlugin, createHost, inlineSecret } from '@pluxel/host'
import { BasePlugin, Plugin, formatPluginNodeReference } from '@pluxel/core'
import {
	generateVaultDeployKey,
	inspectVaultRelease,
	type VaultConfig,
	type VaultStorage,
	type VaultKvTransaction,
} from '@pluxel/core/vault'
import { createHash } from 'node:crypto'
import { Decrypter } from 'age-encryption'
import { inspect } from 'node:util'

function hash(input: string): string {
	return createHash('sha256').update(input).digest('hex')
}
const nsFile = 'kv/' + hash('default') + '/state.enc'
const blobFile = (scope: string, name: string) =>
	'mount/blobs/n-' + hash(scope) + '/' + hash(name) + '.blob'
const aad = new TextEncoder().encode('pluxel.vault.v1/' + nsFile)
const directories: string[] = []
afterEach(async () => {
	vi.restoreAllMocks()
	await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})
async function diskConfig() {
	const prefix = await mkdtemp(join(tmpdir(), 'pluxel-vault-'))
	directories.push(prefix)
	return {
		mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } },
		durableMounts: ['/'],
	} as const
}
type DiskConfig = Awaited<ReturnType<typeof diskConfig>>
const vaultPath = (config: DiskConfig, key: string) =>
	join(config.mounts['/'].prefix, 'services/vault', key)
function setup(
	config: ZenFsConfig = { mounts: { '/': { backend: InMemory } } },
	vaultConfig: VaultConfig = { backend: 'encrypted' },
) {
	return createHost({
		plugins: [],
		services: [],
		coreConfig: { zenfs: config, vault: vaultConfig },
	})
}
const owners = new Map<string, VaultStorage>()
@Plugin()
class Owner extends BasePlugin {
	init() {
		owners.set('one', this.ctx.vault)
	}
}
@Plugin()
class OtherOwner extends BasePlugin {
	init() {
		owners.set('two', this.ctx.vault)
	}
}

function decode(bytes: Uint8Array) {
	return new TextDecoder().decode(bytes)
}
async function decryptState(backend: DiskConfig) {
	const identity = await readFile(vaultPath(backend, 'identity.agekey'), 'utf8')
	const decrypter = new Decrypter()
	decrypter.addIdentity(identity)
	const payload = await decrypter.decrypt(await readFile(vaultPath(backend, 'mount/keys.age')))
	const dek = Buffer.from(JSON.parse(decode(payload)).key, 'base64')
	const key = await crypto.subtle.importKey('raw', dek as BufferSource, 'AES-GCM', false, [
		'decrypt',
		'encrypt',
	])
	const bytes = await readFile(vaultPath(backend, 'mount/' + nsFile))
	const plain = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: aad },
		key,
		bytes.slice(12),
	)
	return { key, snapshot: JSON.parse(decode(new Uint8Array(plain))) }
}
async function writeEncryptedSnapshot(backend: DiskConfig, key: CryptoKey, snapshot: unknown) {
	const nonce = crypto.getRandomValues(new Uint8Array(12))
	const cipher = new Uint8Array(
		await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: nonce, additionalData: aad },
			key,
			new TextEncoder().encode(JSON.stringify(snapshot)),
		),
	)
	await writeFile(vaultPath(backend, 'mount/' + nsFile), new Uint8Array([...nonce, ...cipher]))
}
async function replaceSnapshot(backend: DiskConfig, snapshot: unknown) {
	const { key } = await decryptState(backend)
	await writeEncryptedSnapshot(backend, key, snapshot)
}

describe('Vault structured records', () => {
	it('creates and exposes owner credentials lazily without generating keys during management reads', async () => {
		const backend = await diskConfig()
		const host = await createHost({
			plugins: [declarePlugin(Owner)],
			coreConfig: { zenfs: backend, vault: { backend: 'encrypted' } },
		})
		try {
			await host.start()
			await host.startNode(Owner.nodeAddress())
			const vault = owners.get('one')!
			expect(vault.kv()).toBeDefined()
			expect(vault.blobs().open('unused')).toBeDefined()
			expect(await requireVaultHost(host.ctx).admin.describe()).toMatchObject({
				backend: 'encrypted',
				writable: true,
				present: false,
				unlocked: false,
				hostIdentityPresent: false,
			})
			expect(nativeFs.existsSync(vaultPath(backend, '.'))).toBe(false)
			expect(nativeFs.existsSync(vaultPath(backend, 'identity.agekey'))).toBe(false)
			expect(nativeFs.existsSync(vaultPath(backend, 'mount/keys.age'))).toBe(false)
			expect(nativeFs.existsSync(vaultPath(backend, 'mount/' + nsFile))).toBe(false)
			await expect(vault.kv().get('missing')).resolves.toMatchObject({
				exists: false,
				writable: true,
			})
			expect(nativeFs.existsSync(vaultPath(backend, 'identity.agekey'))).toBe(true)
		} finally {
			await host.close()
		}
	})

	it('reloads shared encrypted files, including replaced revisions, without writing them back', async () => {
		const backend = await diskConfig()
		const writer = await setup(backend)
		await requireVaultHost(writer.ctx).admin.unlock()
		const reader = await setup(backend)
		const directory = await requireFs(reader.ctx).directory('services/vault')
		const writes = vi.spyOn(directory, 'rename')
		const reads = vi.spyOn(directory, 'readFile')
		const observed: unknown[] = []
		try {
			const source = requireVaultHost(writer.ctx).forOwner(writer.ctx).kv()
			const target = requireVaultHost(reader.ctx).forOwner(reader.ctx).kv()
			const subscription = await target.watch('token', (snapshot) => {
				observed.push({ value: snapshot.value, revision: snapshot.revision })
			})
			expect(subscription.snapshot.exists).toBe(false)
			await source.set('token', 'first')
			await expect.poll(() => target.get('token')).toMatchObject({ value: 'first', revision: 1 })
			await source.set('token', 'second')
			await expect
				.poll(() => observed)
				.toEqual([
					{ value: 'first', revision: 1 },
					{ value: 'second', revision: 2 },
				])

			// An external editor/backup can replace content without advancing this instance's revision.
			const { snapshot } = await decryptState(backend)
			snapshot.kv.token = 'external'
			snapshot.revisions.token = 1
			await replaceSnapshot(backend, snapshot)
			await expect.poll(() => target.get('token')).toMatchObject({ value: 'external', revision: 1 })
			snapshot.kv.token = 'same revision'
			await replaceSnapshot(backend, snapshot)
			await expect
				.poll(() => target.get('token'))
				.toMatchObject({ value: 'same revision', revision: 1 })
			snapshot.kv = {}
			snapshot.revisions = {}
			await replaceSnapshot(backend, snapshot)
			await expect
				.poll(() => observed)
				.toEqual([
					{ value: 'first', revision: 1 },
					{ value: 'second', revision: 2 },
					{ value: 'external', revision: 1 },
					{ value: 'same revision', revision: 1 },
					{ value: undefined, revision: 0 },
				])
			expect(writes).not.toHaveBeenCalled()
			await reader.close()
			const readsAfterClose = reads.mock.calls.length
			await source.set('token', 'after close')
			await new Promise((resolve) => setTimeout(resolve, 350))
			expect(reads.mock.calls).toHaveLength(readsAfterClose)
			expect(writes).not.toHaveBeenCalled()
			expect(observed).toHaveLength(5)
		} finally {
			await reader.close()
			await writer.close()
		}
	})

	it('notifies prefix watchers only for changed records on an external replacement', async () => {
		const backend = await diskConfig()
		await using host = await setup(backend)
		const kv = requireVaultHost(host.ctx).forOwner(host.ctx).kv()
		await kv.batch((tx) => {
			tx.delete('gone')
			tx.set('stable', { a: 1, b: 2 })
			tx.set('updated', 'before')
		})
		const observed: string[] = []
		const watch = await kv.watchPrefix('', (row) => {
			observed.push(row.key)
		})
		expect(watch.snapshots.map((row) => row.key)).toEqual(['stable', 'updated'])
		const { snapshot } = await decryptState(backend)
		snapshot.kv.stable = { b: 2, a: 1 }
		snapshot.kv.updated = 'after'
		await replaceSnapshot(backend, snapshot)
		expect(await kv.get('updated')).toMatchObject({ revision: 1, value: 'after' })
		await expect.poll(() => observed).toEqual(['updated'])
		watch.dispose()
	})

	it('retains valid state on a damaged external snapshot and resumes after the file is repaired', async () => {
		const backend = await diskConfig()
		const host = await setup(backend)
		try {
			const kv = requireVaultHost(host.ctx).forOwner(host.ctx).kv()
			await kv.set('token', 'valid')
			await kv.watch('token', () => {})
			const path = vaultPath(backend, 'mount/' + nsFile)
			const valid = await readFile(path)
			const damaged = new Uint8Array(valid)
			damaged[damaged.length - 1] ^= 1
			await writeFile(path, damaged)
			await expect
				.poll(() => requireVaultHost(host.ctx).admin.describe())
				.toMatchObject({
					lastError: { code: 'decrypt_failed' },
				})
			expect(await kv.get('token')).toMatchObject({ value: 'valid' })
			expect(new Uint8Array(await readFile(path))).toEqual(damaged)
			await writeFile(path, valid)
			await expect
				.poll(async () => {
					const state = await requireVaultHost(host.ctx).admin.describe()
					return state.lastError
				})
				.toBeUndefined()
			expect(await readFile(path)).toEqual(valid)
		} finally {
			await host.close()
		}
	})

	it('checks Vault mount persistence before creating keys or saving a secret', async () => {
		const backend = await diskConfig()
		await using host = await setup(
			{
				...backend,
				mounts: { ...backend.mounts, '/services/vault/mount/blobs': InMemory },
			},
			{ backend: 'encrypted', durable: true },
		)
		const vault = requireVaultHost(host.ctx)
		await expect(vault.forOwner(host.ctx).kv().set('token', 'secret')).rejects.toMatchObject({
			code: 'invalid_config',
		})
		expect(nativeFs.existsSync(vaultPath(backend, 'identity.agekey'))).toBe(false)
		expect(nativeFs.existsSync(vaultPath(backend, 'mount/keys.age'))).toBe(false)
		expect(nativeFs.existsSync(vaultPath(backend, 'mount/' + nsFile))).toBe(false)
	})

	it('rejects a durability requirement for read-only deployment bindings at Host creation', async () => {
		// @ts-expect-error Untyped applications must receive the same rejection as typed declarations.
		await expect(setup(undefined, { backend: 'bindings', durable: true })).rejects.toThrow(
			'durable storage requires the encrypted backend',
		)
	})

	it('commits immutable snapshots before returning and preserves revision tombstones across restart', async () => {
		const backend = await diskConfig()
		const host = await setup(backend, { backend: 'encrypted', durable: true })
		try {
			const kv = requireVaultHost(host.ctx).forOwner(host.ctx).kv()
			const input = { token: 'secret', nested: { enabled: true } }
			expect(await kv.get('account')).toMatchObject({
				exists: false,
				revision: 0,
				writable: true,
			})
			const first = await kv.set('account', input, { expectedRevision: 0 })
			input.nested.enabled = false
			expect(first).toMatchObject({ revision: 1, value: { nested: { enabled: true } } })
			expect(Object.isFrozen(first)).toBe(true)
			expect(Object.isFrozen((first.value as typeof input).nested)).toBe(true)
			await expect(kv.set('account', 'stale', { expectedRevision: 0 })).rejects.toMatchObject({
				code: 'revision_conflict',
			})
			expect(
				await kv.delete('account', { expectedRevision: 1 }).then((result) => result.revision),
			).toBe(2)
			expect(
				await kv.set('account', 'new', { expectedRevision: 2 }).then((result) => result.revision),
			).toBe(3)
		} finally {
			await host.close()
		}
		const reopened = await setup(backend, { backend: 'encrypted', durable: true })
		try {
			expect(
				await requireVaultHost(reopened.ctx).forOwner(reopened.ctx).kv().get('account'),
			).toMatchObject({
				revision: 3,
				value: 'new',
			})
		} finally {
			await reopened.close()
		}
	})

	it('does not publish values, revisions or notifications when persistent commit fails', async () => {
		let reject = false
		const host = await setup()
		const directory = await requireFs(host.ctx).directory('services/vault')
		const rename = directory.rename
		vi.spyOn(directory, 'rename').mockImplementation(async (from, to) => {
			if (reject && String(to).endsWith('state.enc')) throw new Error('commit rejected')
			await Reflect.apply(rename, directory, [from, to])
		})
		try {
			const kv = requireVaultHost(host.ctx).forOwner(host.ctx).kv()
			await kv.set('token', 'old')
			const observed: unknown[] = []
			const subscription = await kv.watch('token', (value) => {
				observed.push(value)
			})
			reject = true
			await expect(kv.set('token', 'new')).rejects.toMatchObject({ code: 'io' })
			expect(await kv.get('token')).toEqual(subscription.snapshot)
			expect(observed).toEqual([])
			reject = false
			expect(await kv.set('token', 'committed').then((result) => result.revision)).toBe(2)
		} finally {
			reject = false
			await host.close()
		}
	})

	it('reconciles a published write with a lost acknowledgement before admitting the next transaction', async () => {
		await using host = await setup()
		const kv = requireVaultHost(host.ctx).forOwner(host.ctx).kv()
		await kv.set('token', 'before')
		const fs = await requireFs(host.ctx).directory('services/vault')
		const rename = fs.rename
		const lost = vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
			await Reflect.apply(rename, fs, [from, to])
			throw new Error('acknowledgement lost')
		})
		await expect(kv.set('token', 'on disk', { expectedRevision: 1 })).rejects.toMatchObject({
			code: 'io',
		})
		lost.mockRestore()
		const unreadable = vi
			.spyOn(fs, 'readFile')
			.mockRejectedValueOnce(new Error('recovery unavailable'))
		const blocked = vi.fn()
		await expect(kv.batch(blocked)).rejects.toMatchObject({ code: 'io' })
		expect(blocked).not.toHaveBeenCalled()
		unreadable.mockRestore()
		await expect(kv.set('token', 'stale', { expectedRevision: 1 })).rejects.toMatchObject({
			code: 'revision_conflict',
		})
		expect(await kv.set('token', 'after', { expectedRevision: 2 })).toMatchObject({
			value: 'after',
			revision: 3,
		})
	})

	it('commits a batch atomically, rolls back conflicts and prevents retained transaction access', async () => {
		const host = await setup()
		try {
			const kv = requireVaultHost(host.ctx).forOwner(host.ctx).kv()
			let retained!: VaultKvTransaction
			await kv.batch((tx) => {
				retained = tx
				tx.set('one', 1)
				tx.set('two', 2)
			})
			expect(() => retained.set('late', 3)).toThrow('closed')
			await expect(
				kv.batch((tx) => {
					tx.set('one', 9)
					tx.delete('two', { expectedRevision: 0 })
				}),
			).rejects.toMatchObject({ code: 'revision_conflict' })
			expect(await kv.get('one').then((result) => result.value)).toBe(1)
			expect(await kv.get('two').then((result) => result.value)).toBe(2)
			expect(await kv.keys({ after: 'one', limit: 1 })).toEqual(['two'])
			await expect(kv.keys({ limit: 1001 })).rejects.toMatchObject({ code: 'invalid_config' })
		} finally {
			await host.close()
		}
	})

	it('atomically watches the initial snapshot, observes committed data outside the lock and isolates listener failures', async () => {
		const host = await setup()
		try {
			const logged = vi.spyOn(host.ctx.logger, 'error')
			const kv = requireVaultHost(host.ctx).forOwner(host.ctx).kv()
			const observed: number[] = []
			const sub = await kv.watch('token', async (snapshot) => {
				observed.push(snapshot.revision)
				expect(await kv.get('token').then((result) => result.revision)).toBeGreaterThanOrEqual(
					snapshot.revision,
				)
				throw new Error('consumer apply failed')
			})
			expect(sub.snapshot.revision).toBe(0)
			await kv.set('token', 'a')
			await expect.poll(() => observed).toEqual([1])
			await expect.poll(() => logged.mock.calls).toEqual([['Vault watch listener failed.']])
			await kv.set('token', 'b')
			await expect.poll(() => observed).toEqual([1, 2])
			sub.dispose()
			await kv.set('token', 'c')
			expect(observed).toEqual([1, 2])
		} finally {
			await host.close()
		}
	})

	it('rejects values that cannot form an immutable JSON snapshot without invoking accessors', async () => {
		const host = await setup()
		try {
			const kv = requireVaultHost(host.ctx).forOwner(host.ctx).kv()
			const cycle: Record<string, unknown> = {}
			cycle.self = cycle
			for (const value of [
				new Date(),
				Number.NaN,
				undefined,
				cycle,
				Object.defineProperty({}, 'hidden', {
					get() {
						throw new Error('getter ran')
					},
				}),
				Object.assign(Array<unknown>(1), { misplaced: 'lost on serialization' }),
				{
					get secret() {
						throw new Error('getter ran')
					},
				},
			]) {
				await expect(kv.set('invalid', value)).rejects.toMatchObject({ code: 'invalid_format' })
			}
			expect(await kv.get('invalid').then((result) => result.revision)).toBe(0)
		} finally {
			await host.close()
		}
	})

	it('serves bindings without Fs, disk, encryption keys or writable fallback', async () => {
		const host = await createHost({
			plugins: [declarePlugin(Owner), declarePlugin(OtherOwner)],
			coreConfig: { vault: { backend: 'bindings' } },
		})
		try {
			requireVaultHost(host.ctx).installBindings([
				{
					owner: Owner.nodeAddress(),
					key: 'primary',
					value: { token: 'from-env' },
					source: 'env',
				},
				{ owner: Owner.nodeAddress(), key: 'missing', value: undefined, source: 'env' },
			])
			await host.start()
			await host.startNode(Owner.nodeAddress())
			await host.startNode(OtherOwner.nodeAddress())
			const first = owners.get('one')!.kv()
			expect(await first.get('primary')).toMatchObject({
				source: 'env',
				writable: false,
				value: { token: 'from-env' },
			})
			expect(await first.get('missing')).toMatchObject({
				source: 'env',
				exists: false,
				writable: false,
			})
			await expect(first.set('primary', 'new')).rejects.toMatchObject({ code: 'read_only' })
			await expect(owners.get('two')!.kv().get('primary')).resolves.toMatchObject({ exists: false })
			expect(await requireVaultHost(host.ctx).admin.describe()).toMatchObject({
				present: false,
				hostIdentityPresent: false,
			})
			await expect(first.get('unknown')).resolves.toMatchObject({ exists: false, writable: false })
		} finally {
			await host.close()
		}
	})

	it('overlays whole records without mixing or persisting deployment values', async () => {
		const backend = await diskConfig()
		const owner = Owner.nodeAddress()
		{
			await using saved = await setup(backend)
			await requireVaultHost(saved.ctx).forScope({ owner }).kv().set('primary', {
				refreshToken: 'persisted',
			})
		}
		const physicalScope = hash('plugin-' + pluginNodePhysicalKey(owner))
		expect(nativeFs.existsSync(vaultPath(backend, `mount/kv/${physicalScope}/state.enc`))).toBe(
			true,
		)
		const host = await createHost({
			plugins: [
				declarePlugin(Owner, { vault: { primary: inlineSecret({ token: 'deployment' }) } }),
			],
			coreConfig: { zenfs: backend, vault: { backend: 'encrypted' } },
		})
		try {
			const kv = requireVaultHost(host.ctx).forScope({ owner }).kv()
			expect(await kv.get('primary').then((result) => result.value)).toEqual({
				token: 'deployment',
			})
			await expect(
				kv.batch((tx) => {
					tx.set('other', 1)
					tx.delete('primary')
				}),
			).rejects.toMatchObject({ code: 'read_only' })
			expect(await kv.get('other').then((result) => result.exists)).toBe(false)
		} finally {
			await host.close()
		}
		const next = await setup(backend)
		try {
			expect(
				await requireVaultHost(next.ctx)
					.forScope({ owner })
					.kv()
					.get('primary')
					.then((result) => result.value),
			).toEqual({ refreshToken: 'persisted' })
		} finally {
			await next.close()
		}
	})

	it('watches new keys and deletions in a prefix and never leaks another owner namespace', async () => {
		const host = await createHost({
			plugins: [declarePlugin(Owner), declarePlugin(OtherOwner)],
			services: [],
			coreConfig: { vault: { backend: 'encrypted' } },
		})
		try {
			await host.start()
			await host.startNode(Owner.nodeAddress())
			await host.startNode(OtherOwner.nodeAddress())
			const one = owners.get('one')!.kv({ namespace: 'accounts' })
			const two = owners.get('two')!.kv({ namespace: 'accounts' })
			await one.set('account/first', { token: 'one' })
			expect(await two.get('account/first').then((result) => result.exists)).toBe(false)
			const seen: Array<[string, boolean]> = []
			const sub = await one.watchPrefix('account/', (snapshot) => {
				seen.push([snapshot.key, snapshot.exists])
			})
			expect(sub.snapshots.map((snapshot) => snapshot.key)).toEqual(['account/first'])
			await one.set('account/new', 'new')
			await expect.poll(() => seen).toEqual([['account/new', true]])
			await one.delete('account/first')
			await expect
				.poll(() => seen)
				.toEqual([
					['account/new', true],
					['account/first', false],
				])
			await host.stopNode(Owner.nodeAddress())
			await expect(one.get('account/new')).rejects.toThrow('stopped')
			sub.dispose()
		} finally {
			await host.close()
		}
	})

	describe('tampered snapshot rejection', () => {
		let templatePrefix: string
		let templateKey: CryptoKey

		beforeAll(async () => {
			templatePrefix = await mkdtemp(join(tmpdir(), 'pluxel-vault-template-'))
			const templateBackend = {
				mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix: templatePrefix } },
				durableMounts: ['/'],
			} as const
			await using host = await setup(templateBackend)
			await requireVaultHost(host.ctx).forOwner(host.ctx).kv().set('token', 'initial')
			await host.close()
			const decrypted = await decryptState(templateBackend)
			templateKey = decrypted.key
		})

		afterAll(async () => {
			if (templatePrefix) await rm(templatePrefix, { recursive: true, force: true })
		})

		async function cloneTemplate(): Promise<DiskConfig> {
			const backend = await diskConfig()
			await cp(templatePrefix, backend.mounts['/'].prefix, { recursive: true })
			return backend
		}

		it.each([undefined, 2, 3])(
			'rejects unsupported snapshot version %s without rewriting storage',
			async (version) => {
				const backend = await cloneTemplate()
				await writeEncryptedSnapshot(backend, templateKey, {
					kind: 'pluxel.vault.namespace',
					version,
					kv: { token: 'saved' },
					revisions: { token: 1 },
				})
				const before = await readFile(vaultPath(backend, 'mount/' + nsFile))
				await using invalid = await setup(backend)
				await expect(
					requireVaultHost(invalid.ctx).forOwner(invalid.ctx).kv().get('token'),
				).rejects.toMatchObject({ code: 'invalid_format' })
				expect(await readFile(vaultPath(backend, 'mount/' + nsFile))).toEqual(before)
			},
		)

		it.each([undefined, {}, { token: 0 }, { token: 1.5 }])(
			'rejects invalid snapshot revisions %j without rewriting storage',
			async (revisions) => {
				const backend = await cloneTemplate()
				await writeEncryptedSnapshot(backend, templateKey, {
					kind: 'pluxel.vault.snapshot',
					version: 1,
					kv: { token: 'saved' },
					revisions,
				})
				const before = await readFile(vaultPath(backend, 'mount/' + nsFile))
				await using invalid = await setup(backend)
				await expect(
					requireVaultHost(invalid.ctx).forOwner(invalid.ctx).kv().get('token'),
				).rejects.toMatchObject({ code: 'invalid_format' })
				expect(await readFile(vaultPath(backend, 'mount/' + nsFile))).toEqual(before)
			},
		)
	})

	it('rekeys only the envelope, reopens with explicit deployment identity and rejects missing or damaged state', async () => {
		const backend = await diskConfig()
		const host = await setup(backend)
		await requireVaultHost(host.ctx).forOwner(host.ctx).kv().set('token', 'secret')
		const before = await readFile(vaultPath(backend, 'mount/' + nsFile))
		const pair = await requireVaultHost(host.ctx).admin.generateDeployKey()
		await requireVaultHost(host.ctx).admin.setDeployRecipients([pair.publicKey])
		await requireVaultHost(host.ctx).admin.rekey()
		expect(await readFile(vaultPath(backend, 'mount/' + nsFile))).toEqual(before)
		await host.close()
		await unlink(vaultPath(backend, 'identity.agekey'))
		{
			await using locked = await setup(backend)
			expect(await requireVaultHost(locked.ctx).admin.describe()).toMatchObject({
				present: true,
				unlocked: false,
				hostIdentityPresent: false,
			})
			await expect(
				requireVaultHost(locked.ctx).forOwner(locked.ctx).kv().get('token'),
			).rejects.toMatchObject({ code: 'access_denied' })
			expect(nativeFs.existsSync(vaultPath(backend, 'identity.agekey'))).toBe(false)
		}
		const unlocked = await setup(backend, { backend: 'encrypted', deployIdentity: pair.privateKey })
		try {
			expect(
				await requireVaultHost(unlocked.ctx)
					.forOwner(unlocked.ctx)
					.kv()
					.get('token')
					.then((result) => result.value),
			).toBe('secret')
			expect(
				await requireVaultHost(unlocked.ctx)
					.admin.describe()
					.then((result) => result.unlockedBy),
			).toBe('deploy')
		} finally {
			await unlocked.close()
		}
		const original = await readFile(vaultPath(backend, 'mount/' + nsFile))
		const damaged = new Uint8Array(original)
		damaged[damaged.length - 1] ^= 1
		await writeFile(vaultPath(backend, 'mount/' + nsFile), damaged)
		{
			await using damagedHost = await setup(backend, {
				backend: 'encrypted',
				deployIdentity: pair.privateKey,
			})
			await expect(
				requireVaultHost(damagedHost.ctx).forOwner(damagedHost.ctx).kv().get('token'),
			).rejects.toMatchObject({ code: 'decrypt_failed' })
		}
		expect(new Uint8Array(await readFile(vaultPath(backend, 'mount/' + nsFile)))).toEqual(damaged)
		await unlink(vaultPath(backend, 'mount/' + nsFile))
		await using missingState = await setup(backend, {
			backend: 'encrypted',
			deployIdentity: pair.privateKey,
		})
		await expect(
			requireVaultHost(missingState.ctx).forOwner(missingState.ctx).kv().get('token'),
		).rejects.toMatchObject({ code: 'invalid_format' })
	})
})

describe('Vault release and scope persistence', () => {
	const owner = Owner.nodeAddress()
	let sealedFixture: { privateKey: string; ciphertext: Uint8Array; otherPrivateKey: string }

	beforeAll(async () => {
		const { generateIdentity, identityToRecipient } = await import('age-encryption')
		const { sealVault } = await import('@pluxel/core/vault')
		const [privateKey, otherPrivateKey] = await Promise.all([
			generateIdentity(),
			generateIdentity(),
		])
		const ciphertext = await sealVault(
			[
				{ owner, kind: 'kv', key: 'token', revision: 3, value: 'deployed' },
				{ owner, kind: 'kv-delete', key: 'removed', revision: 7 },
				{ owner, kind: 'blob', key: 'client/cert', bytes: new Uint8Array([0, 255]) },
			],
			[await identityToRecipient(privateKey)],
		)
		sealedFixture = { privateKey, ciphertext, otherPrivateKey }
	})

	function sealFixture() {
		return {
			privateKey: sealedFixture.privateKey,
			ciphertext: Uint8Array.from(sealedFixture.ciphertext),
			otherPrivateKey: sealedFixture.otherPrivateKey,
		}
	}

	it('opens one age release for concurrent KV and blob reads, and discloses only selected metadata', async () => {
		const { privateKey, ciphertext } = sealFixture()
		await using host = await createHost({
			plugins: [declarePlugin(Owner)],
			coreConfig: { vault: { backend: 'sealed', ciphertext, deployIdentity: privateKey } },
		})
		ciphertext.fill(0)
		await host.start()
		await host.startNode(owner)
		const store = owners.get('one')!
		const admin = requireVaultHost(host.ctx).admin
		expect(await admin.describe()).toMatchObject({ present: true, unlocked: false })
		const unlocked = vi.fn()
		const off = admin.onUnlock(unlocked)
		const [t, b] = await Promise.all([
			store.kv().get('token'),
			store.blobs().open('client/cert').readBytes(),
		])
		expect(t).toMatchObject({ value: 'deployed', revision: 3, writable: false })
		expect(b).toEqual(new Uint8Array([0, 255]))
		expect(unlocked).toHaveBeenCalledTimes(1)
		expect(await store.kv().get('removed')).toMatchObject({ exists: false, revision: 7 })
		expect(await admin.metadata({ owner, kv: true, blobs: true })).toEqual({
			kv: [{ key: 'token', exists: true, revision: 3, source: 'kv', writable: false }],
			blobs: ['client/cert'],
		})
		await expect(store.kv().delete('token')).rejects.toMatchObject({ code: 'read_only' })
		await expect(store.blobs().open('client/cert').delete()).rejects.toMatchObject({
			code: 'read_only',
		})
		off()
	})

	it('distinguishes missing identity, invalid age material and a malformed release without publishing metadata', async () => {
		const { privateKey, ciphertext, otherPrivateKey: other } = sealFixture()
		const corrupt = Uint8Array.from(ciphertext)
		corrupt[corrupt.length - 1] ^= 1
		const { Encrypter, identityToRecipient } = await import('age-encryption')
		const encrypter = new Encrypter()
		encrypter.addRecipient(await identityToRecipient(privateKey))
		const invalid = await encrypter.encrypt(
			new TextEncoder().encode('{"kind":"pluxel.vault.release","version":2,"records":[]}'),
		)
		for (const [identity, bytes, code] of [
			[undefined, ciphertext, 'missing_identity'],
			['invalid identity', ciphertext, 'invalid_config'],
			[other, ciphertext, 'decrypt_failed'],
			[privateKey, corrupt, 'decrypt_failed'],
			[privateKey, invalid, 'invalid_format'],
		] as const) {
			await using host = await createHost({
				plugins: [],
				coreConfig: { vault: { backend: 'sealed', deployIdentity: identity, ciphertext: bytes } },
			})
			const admin = requireVaultHost(host.ctx).admin
			const listener = vi.fn()
			admin.onUnlock(listener)
			await expect(admin.metadata({ owner, kv: true })).rejects.toMatchObject({ code })
			expect(await admin.describe()).toMatchObject({ unlocked: false, lastError: { code } })
			expect(listener).not.toHaveBeenCalled()
		}
	})

	it('validates every record of an authenticated release before announcing the unlock', async () => {
		const { Encrypter, generateIdentity, identityToRecipient } = await import('age-encryption')
		const privateKey = await generateIdentity()
		const enc = new Encrypter()
		enc.addRecipient(await identityToRecipient(privateKey))
		const record = {
			owner: formatPluginNodeReference(owner),
			kind: 'kv',
			key: 'live',
			revision: 1,
			value: true,
		}
		for (const invalid of [
			{ ...record, key: '__proto__' },
			{ ...record, key: 'other', namespace: '' },
			{ ...record, key: 'other', ignored: true },
			record,
			{ owner: record.owner, kind: 'blob', key: 'cert', data: 'AB==' },
		]) {
			const ciphertext = await enc.encrypt(
				new TextEncoder().encode(
					JSON.stringify({
						kind: 'pluxel.vault.release',
						version: 1,
						records: [record, invalid],
					}),
				),
			)
			await using host = await setup(undefined, {
				backend: 'sealed',
				ciphertext,
				deployIdentity: privateKey,
			})
			const admin = requireVaultHost(host.ctx).admin
			const opened = vi.fn()
			admin.onUnlock(opened)
			await expect(admin.metadata({ owner, kv: true })).rejects.toMatchObject({
				code: 'invalid_format',
			})
			expect(opened).not.toHaveBeenCalled()
		}
	})

	it('verifies staged encrypted files before publishing and refuses to seed over unknown files', async () => {
		const { privateKey, ciphertext } = sealFixture()
		const backend = await diskConfig()
		await using host = await setup(backend, {
			backend: 'encrypted',
			seed: ciphertext,
			deployIdentity: privateKey,
		})
		const fs = await requireFs(host.ctx).directory('services/vault')
		const admin = requireVaultHost(host.ctx).admin
		const opened = vi.fn()
		admin.onUnlock(opened)
		await fs.writeFile('unrecognized.enc', 'preserve')
		await expect(admin.preflight()).rejects.toMatchObject({ code: 'invalid_format' })
		expect(await fs.readFile('unrecognized.enc', 'utf8')).toBe('preserve')
		expect(nativeFs.existsSync(vaultPath(backend, 'identity.agekey'))).toBe(false)
		await fs.unlink('unrecognized.enc')
		const rename = fs.rename
		const damaged = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
			await Reflect.apply(rename, fs, [from, to])
			if (String(to).endsWith('.blob')) await fs.writeFile(to, new Uint8Array(1))
		})
		await expect(admin.preflight()).rejects.toMatchObject({ code: 'io' })
		expect(nativeFs.existsSync(vaultPath(backend, 'mount'))).toBe(false)
		expect(opened).not.toHaveBeenCalled()
		damaged.mockRestore()
		expect(await admin.metadata({ owner, blobs: true })).toEqual({ blobs: ['client/cert'] })
		expect(opened).toHaveBeenCalledOnce()
	})

	it('sorts five hundred names once across five pages and reuses the index after rotation', async () => {
		await using host = await setup()
		const kv = requireVaultHost(host.ctx).forOwner(host.ctx).kv()
		await kv.batch((tx) => {
			for (let i = 499; i >= 0; i--) tx.set('page-' + String(i).padStart(4, '0'), i)
		})
		const sorts = vi.spyOn(Array.prototype, 'sort')
		let after: string | undefined
		for (let i = 0; i < 5; i++) {
			const names = await kv.keys({ after, limit: 100 })
			expect(names).toHaveLength(100)
			expect(names[0]).toBe('page-' + String(i * 100).padStart(4, '0'))
			after = names.at(-1)
		}
		expect(after).toBe('page-0499')
		await kv.set('page-0000', 'rotated')
		expect(await kv.keys({ limit: 1 })).toEqual(['page-0000'])
		expect(
			sorts.mock.contexts.filter((list) => Array.isArray(list) && list.length === 500),
		).toHaveLength(1)
	})

	it('reads and replaces only the selected namespace or blob on an open mount', async () => {
		const backend = await diskConfig()
		await using host = await setup(backend)
		const storage = requireVaultHost(host.ctx).forOwner(host.ctx)
		const kv = storage.kv()
		const blob = storage.blobs().open('certificate')
		await kv.set('token', 'expected')
		await storage.kv({ namespace: 'other' }).set('token', 'unrelated')
		await blob.writeText('ABCDE')
		const fs = await requireFs(host.ctx).directory('services/vault')
		const reads = vi.spyOn(fs, 'readFile')
		const writes = vi.spyOn(fs, 'rename')
		expect(await blob.readText()).toBe('ABCDE')
		const certificatePath = blobFile('default', 'certificate')
		expect(reads.mock.calls.map(([path]) => path)).toEqual([certificatePath])
		const blobStat = await fs.stat(certificatePath)
		expect(blobStat.size).toBe(5 + 'certificate'.length + 2 + 2 * (12 + 16))
		reads.mockClear()
		await blob.writeText('12345')
		expect(reads).not.toHaveBeenCalled()
		expect(writes.mock.calls.map(([, to]) => to)).toEqual([certificatePath])
		writes.mockClear()
		await kv.set('token', 'rotated')
		const path = 'mount/' + nsFile
		expect(reads.mock.calls.map(([file]) => file)).toEqual([path])
		expect(writes.mock.calls.map(([, file]) => file)).toEqual([path])
		const namespaceStat = await fs.stat(path)
		expect(namespaceStat.size).toBe(
			12 +
				16 +
				Buffer.byteLength(
					JSON.stringify({
						version: 1,
						kv: { token: 'rotated' },
						revisions: { token: 2 },
					}),
				),
		)
	})

	it('resolves exact bindings without opening the encrypted backend', async () => {
		const backend = await diskConfig()
		await using host = await createHost({
			plugins: [declarePlugin(Owner, { vault: { primary: inlineSecret('bound') } })],
			coreConfig: { zenfs: backend, vault: { backend: 'encrypted' } },
		})
		await host.start()
		await host.startNode(owner)
		const kv = owners.get('one')!.kv()
		const dir = await requireFs(host.ctx).directory('services/vault')
		const reads = vi.spyOn(dir, 'readFile'),
			writes = vi.spyOn(dir, 'rename')
		expect(await kv.get('primary')).toMatchObject({ exists: true, source: 'code' })
		expect(reads).not.toHaveBeenCalled()
		expect(writes).not.toHaveBeenCalled()
		expect(await kv.keys()).toEqual(['primary'])
		const metadata = await requireVaultHost(host.ctx).admin.metadata({ owner, kv: true })
		expect(metadata.kv?.map((r) => [r.key, r.exists])).toEqual([['primary', true]])
	})

	it('reads the last committed view while a transaction awaits and writes another scope independently', async () => {
		await using host = await setup()
		const root = requireVaultHost(host.ctx).forOwner(host.ctx)
		const first = root.kv(),
			second = root.kv({ namespace: 'other' })
		await first.set('live', 'old')
		const fs = await requireFs(host.ctx).directory('services/vault')
		const path = 'mount/' + nsFile
		const before = await fs.stat(path)
		const reads = vi.spyOn(fs, 'readFile')
		const clock = vi.spyOn(Date, 'now').mockReturnValue(before.ctimeMs + 100)
		try {
			await first.get('live', { verify: true })
		} finally {
			clock.mockRestore()
		}
		const after = await fs.stat(path)
		expect(after.ctimeMs).toBeGreaterThan(before.ctimeMs)
		expect(await first.get('live')).toMatchObject({ value: 'old' })
		expect(reads.mock.calls.map(([file]) => file)).toEqual([path])
		const entered = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>()
		const pending = first.batch(async (tx) => {
			tx.set('live', 'new')
			expect(tx.get('live').value).toBe('new')
			entered.resolve()
			await release.promise
		})
		try {
			await entered.promise
			expect(await first.get('live')).toMatchObject({ value: 'old' })
			expect(await second.set('live', 'independent')).toMatchObject({ revision: 1 })
		} finally {
			release.resolve()
			await pending
		}
		expect(await first.get('live')).toMatchObject({ value: 'new' })
	})

	it('publishes a complete seed once and authenticates the scope and logical blob name', async () => {
		const { privateKey, ciphertext } = sealFixture()
		const backend = await diskConfig()
		const open = () =>
			createHost({
				plugins: [declarePlugin(Owner)],
				coreConfig: {
					zenfs: backend,
					vault: { backend: 'encrypted', seed: ciphertext, deployIdentity: privateKey },
				},
			})
		await using first = await open()
		const fs = await requireFs(first.ctx).directory('services/vault')
		const rename = fs.rename
		const interrupted = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
			if (String(to) === 'mount') throw Error('interrupted seed')
			return Reflect.apply(rename, fs, [from, to])
		})
		await expect(requireVaultHost(first.ctx).admin.preflight()).rejects.toMatchObject({
			code: 'io',
		})
		expect(nativeFs.existsSync(vaultPath(backend, 'mount'))).toBe(false)
		interrupted.mockRestore()
		await first.start()
		await first.startNode(owner)
		const storage = owners.get('one')!
		expect(await storage.kv().get('token')).toMatchObject({ value: 'deployed', revision: 3 })
		expect(await storage.kv().get('removed')).toMatchObject({ exists: false, revision: 7 })
		await storage.kv().set('token', 'rotated')
		const b = storage.blobs().open('cert')
		await b.writeText('another file')
		expect(await storage.blobs().list()).toEqual(['cert', 'client/cert'])
		const upper = storage.blobs().open('CERT')
		await upper.writeText('uppercase')
		expect(await upper.readText()).toBe('uppercase')
		expect(await b.readText()).toBe('another file')
		const long = '資'.repeat(510)
		await storage.blobs().open(long).writeText('long name')
		expect(await storage.blobs().list()).toEqual(['CERT', 'cert', 'client/cert', long])

		const leadingBom = '\uFEFFcertificate'
		await storage.blobs().open(leadingBom).writeText('bom is part of this name')
		expect(await storage.blobs().list()).toContain(leadingBom)
		expect(await storage.blobs().open(leadingBom).readText()).toBe('bom is part of this name')
		const scope = 'plugin-' + pluginNodePhysicalKey(owner)
		const original = blobFile(scope, 'client/cert')
		const noncanonical = original.replace(
			/([a-f0-9]{64})\.blob$/,
			(_, hex: string) => hex.toUpperCase() + '.blob',
		)
		await fs.rename(original, noncanonical)
		await expect(
			requireVaultHost(first.ctx).admin.metadata({ owner, blobs: true }),
		).rejects.toMatchObject({ code: 'invalid_format' })
		await fs.rename(noncanonical, original)

		await writeFile(
			vaultPath(backend, blobFile(scope, 'cert')),
			await readFile(vaultPath(backend, original)),
		)
		await expect(b.readBytes()).rejects.toMatchObject({ code: 'decrypt_failed' })
		await first.close()
		await using next = await open()
		await next.start()
		await next.startNode(owner)
		expect(await owners.get('one')!.kv().get('token')).toMatchObject({
			value: 'rotated',
			revision: 4,
		})
	})
})

describe('Vault maintenance boundaries', () => {
	it('validates age identity input before creating files and reads native age-keygen output', async () => {
		const backend = await diskConfig()
		{
			await using host = await setup(backend, {
				backend: 'encrypted',
				deployIdentity: 'invalid key',
			})
			const admin = requireVaultHost(host.ctx).admin
			await expect(admin.preflight()).rejects.toMatchObject({ code: 'invalid_config' })
			expect(nativeFs.existsSync(vaultPath(backend, '.'))).toBe(false)
		}
		{
			await using host = await setup(backend, {
				backend: 'encrypted',
				deployIdentity: '\r\n# only a comment\r\n',
			})
			const { admin } = requireVaultHost(host.ctx)
			expect(await admin.describe()).toMatchObject({ deploy: { identityPresent: false } })
			// Use the normal Vault view so the mount and local key are initialized together.
			await requireVaultHost(host.ctx).forOwner(host.ctx).kv().set('token', 'fixture')
		}
		const path = vaultPath(backend, 'identity.agekey')
		const key = await readFile(path, 'utf8')
		await writeFile(path, '# created: fixture\r\n  ' + key + '  # identity\r\n')
		{
			await using host = await setup(backend)
			const vault = requireVaultHost(host.ctx)
			await expect(vault.forOwner(host.ctx).kv().get('token')).resolves.toMatchObject({
				value: 'fixture',
			})
		}
		await writeFile(path, new Uint8Array([0xff]))
		await using host = await setup(backend)
		await expect(requireVaultHost(host.ctx).admin.describe()).resolves.toMatchObject({
			present: true,
			unlocked: false,
			lastError: { code: 'invalid_config' },
		})
	})

	it('isolates ordinary host scopes from the canonical plugin namespace', async () => {
		const plan = createCoreContextHost({ vault: { backend: 'encrypted' } })
		const root = plan.createRoot()
		const unaddressed = plan.createScope(root, 'arbitrary')
		const owner = Owner.nodeAddress()
		const vault = requireVaultHost(root)
		const plugin = vault.forScope({ owner }).kv()
		const host = vault
			.forOwner(unaddressed)
			.kv({ namespace: 'plugin-' + pluginNodePhysicalKey(owner) })
		try {
			await plugin.set('token', 'belongs to plugin')
			await expect(host.get('token')).resolves.toMatchObject({ exists: false })
			await host.set('token', 'host-only')
			await expect(plugin.get('token')).resolves.toMatchObject({ value: 'belongs to plugin' })
		} finally {
			await root.effects.dispose()
		}
	})

	it('rejects async transaction reentry and observes only changes in live records', async () => {
		await using host = await setup()
		const vault = requireVaultHost(host.ctx).forOwner(host.ctx)
		const kv = vault.kv()
		const observed = vi.fn()
		const watch = await kv.watch('absent', observed)
		await kv.batch(async (tx) => {
			await Promise.resolve()
			await expect(vault.kv().set('same', true)).rejects.toMatchObject({ code: 'invalid_config' })
			await expect(kv.delete('absent')).rejects.toMatchObject({ code: 'invalid_config' })
			await expect(kv.batch(() => {})).rejects.toMatchObject({ code: 'invalid_config' })
			await expect(vault.kv({ namespace: 'other' }).set('cross', true)).rejects.toMatchObject({
				code: 'invalid_config',
			})
			tx.set('committed', true)
		})
		await expect(kv.delete('absent', { expectedRevision: 0 })).resolves.toEqual(watch.snapshot)
		expect(observed).not.toHaveBeenCalled()
		await expect(kv.watch('absent', null as never)).rejects.toMatchObject({
			code: 'invalid_config',
		})
		watch.dispose()
	})

	it('strict reads verify the current ciphertext while another transaction waits', async () => {
		const backend = await diskConfig()
		await using host = await setup(backend)
		const kv = requireVaultHost(host.ctx).forOwner(host.ctx).kv()
		await kv.set('token', 'preserved')
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const pending = kv.batch(async (tx) => {
			tx.set('token', 'attempted change')
			entered.resolve()
			await release.promise
		})
		const path = vaultPath(backend, 'mount/' + nsFile)
		try {
			await entered.promise
			const damaged = await readFile(path)
			damaged[damaged.length - 1] ^= 1
			await writeFile(path, damaged)
			await expect(kv.get('token')).resolves.toMatchObject({ value: 'preserved' })
			await expect(kv.get('token', { verify: true })).rejects.toMatchObject({
				code: 'decrypt_failed',
			})
		} finally {
			release.resolve()
			await expect(pending).rejects.toMatchObject({ code: 'decrypt_failed' })
		}
	})

	it('bounds values and blobs, supports schema reads and cancels precommit without exposing credentials', async () => {
		await using host = await setup(undefined, {
			backend: 'encrypted',
			limits: { valueBytes: 64, blobBytes: 8 },
		})
		const storage = requireVaultHost(host.ctx).forOwner(host.ctx)
		const kv = storage.kv()
		const abort = new AbortController()
		const reason = new Error('cancel Vault transaction')
		await expect(
			kv.batch(
				(tx) => {
					tx.set('pending', { exists: true })
					abort.abort(reason)
				},
				{ signal: abort.signal },
			),
		).rejects.toBe(reason)
		await expect(kv.get('pending')).resolves.toMatchObject({ exists: false })
		await expect(kv.set('large', 'x'.repeat(64))).rejects.toMatchObject({ code: 'invalid_format' })
		await kv.set('token', JSON.parse('{"__proto__":true,"token":"test-secret"}'))
		const raw = await kv.get<Record<string, unknown>>('token')
		if (!raw.exists) throw new Error('Expected a credential')
		expect(Object.getPrototypeOf(raw.value)).toBe(Object.prototype)
		expect(Object.hasOwn(raw.value, '__proto__')).toBe(true)
		const length = await kv.read('token', {
			'~standard': {
				version: 1 as const,
				vendor: 'test',
				validate: (input: unknown) => ({ value: Object.keys(input as object).length }),
			},
		})
		expect(length).toMatchObject({ exists: true, value: 2 })
		const schema = {
			'~standard': {
				version: 1 as const,
				vendor: 'test',
				validate: () => ({ issues: [{ message: 'test-secret' }] }),
			},
		}
		const failure = await kv.read('token', schema).catch((error: unknown) => error)
		expect(failure).toMatchObject({ code: 'validation_failed' })
		expect(inspect(failure)).not.toContain('test-secret')
		const blob = storage.blobs().open('bounded')
		await expect(blob.writeBytes(new Uint8Array(9))).rejects.toMatchObject({
			code: 'invalid_format',
		})
		await expect(blob.writeBytes([0xff] as never)).rejects.toMatchObject({ code: 'invalid_format' })
		await blob.writeBytes(new Uint8Array([0xff]))
		await expect(blob.readText()).rejects.toMatchObject({ code: 'invalid_format' })
	})

	it('rotates the DEK, restores a missing local identity and verifies a sealed export', async () => {
		const backend = await diskConfig()
		const owner = Owner.nodeAddress()
		const deploy = await generateVaultDeployKey()
		expect(inspect(deploy)).not.toContain(deploy.privateKey)
		{
			await using host = await setup(backend)
			const { admin } = requireVaultHost(host.ctx)
			const scope = requireVaultHost(host.ctx).forScope({ owner })
			await scope.kv().set('creds', { token: 'fixture' })
			await scope.kv().set('discard', 'obsolete')
			await scope.kv().delete('discard')
			await scope.blobs().open('certificate').writeText('payload')
			await admin.setDeployRecipients([deploy.publicKey])
			const envelopePath = vaultPath(backend, 'mount/keys.age')
			const envelopeKey = async () => {
				const decrypter = new Decrypter()
				decrypter.addIdentity(deploy.privateKey)
				return JSON.parse(decode(await decrypter.decrypt(await readFile(envelopePath)))).key
			}
			const before = await envelopeKey()
			const fs = await requireFs(host.ctx).directory('services/vault')
			const move = fs.rename
			const interrupted = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
				if (String(from) === '.rotation' && String(to) === 'mount')
					throw Error('rotation interrupted')
				return Reflect.apply(move, fs, [from, to])
			})
			await expect(admin.rotateDataKey()).rejects.toMatchObject({ code: 'io' })
			expect(await envelopeKey()).toBe(before)
			interrupted.mockRestore()
			await admin.rotateDataKey()
			expect(await envelopeKey()).not.toBe(before)
			await expect(admin.verify()).resolves.toEqual({ namespaces: 1, blobs: 1 })
			await expect(admin.compact()).resolves.toEqual({ removedTombstones: 1 })
			await expect(scope.kv().get('discard')).resolves.toMatchObject({ exists: false, revision: 0 })
			const sealed = await admin.exportSealed([{ owner }], [deploy.publicKey])
			const metadata = await inspectVaultRelease(sealed, deploy.privateKey)
			for (const row of metadata) expect(Object.getOwnPropertySymbols(row.owner)).toEqual([])
			const reference = formatPluginNodeReference(owner)
			expect(
				metadata.map(({ owner: node, ...record }) => ({
					owner: formatPluginNodeReference(node),
					record,
				})),
			).toEqual([
				{ owner: reference, record: { key: 'creds', kind: 'kv', revision: 1 } },
				{ owner: reference, record: { key: 'certificate', kind: 'blob' } },
			])
		}
		await unlink(vaultPath(backend, 'identity.agekey'))
		{
			await using host = await setup(backend)
			const { admin } = requireVaultHost(host.ctx)
			await expect(admin.unlock({ identity: deploy.privateKey })).resolves.toMatchObject({
				unlockedBy: 'deploy',
			})
			await expect(admin.rotateHostKey()).resolves.toMatchObject({ hostIdentityPresent: true })
		}
		await using reopened = await setup(backend)
		const storage = requireVaultHost(reopened.ctx).forScope({ owner })
		await expect(storage.kv().get('creds')).resolves.toMatchObject({ value: { token: 'fixture' } })
		await expect(storage.blobs().open('certificate').readText()).resolves.toBe('payload')
	})

	it('restores the last published directory after an interrupted switch and supports external-only mounts', async () => {
		const backend = await diskConfig()
		const deploy = await generateVaultDeployKey()
		const config = {
			backend: 'encrypted',
			hostIdentity: false,
			deployIdentity: deploy.privateKey,
		} as const
		{
			await using host = await setup(backend, config)
			const vault = requireVaultHost(host.ctx)
			await vault.forOwner(host.ctx).kv().set('token', 'preserved')
			await expect(vault.admin.setDeployRecipients([])).rejects.toMatchObject({
				code: 'invalid_config',
			})
			await expect(vault.admin.rotateHostKey()).rejects.toMatchObject({ code: 'read_only' })
		}
		expect(nativeFs.existsSync(vaultPath(backend, 'identity.agekey'))).toBe(false)
		await renameOnDisk(vaultPath(backend, 'mount'), vaultPath(backend, '.previous'))
		await using recovered = await setup(backend, config)
		const vault = requireVaultHost(recovered.ctx)
		expect(await vault.admin.describe()).toMatchObject({
			present: true,
			unlocked: false,
			hostIdentityPresent: false,
		})
		await expect(vault.forOwner(recovered.ctx).kv().get('token')).resolves.toMatchObject({
			value: 'preserved',
		})
		expect(nativeFs.existsSync(vaultPath(backend, '.previous'))).toBe(false)
	})
})
