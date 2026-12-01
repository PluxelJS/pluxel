import { sha256 } from '@noble/hashes/sha2.js'
import type { FsPromises } from '../fs/service'
import { writeFileAtomic } from '../fs/atomic'
import {
	decodeBytes,
	encodeBytes,
	emptyNamespace,
	openRelease,
	type NamespaceState,
} from './archive'
import { VaultError } from './error'
import { blobFile, blobName, scopeId, validateKey } from './paths'
import type { VaultServiceConfig, VaultUnlockSource } from './types'
import { cloneJson, freezeJson } from './value'

const ROOT = 'mount'
const ENVELOPE = 'mount/keys.age'
const IDENTITY = 'identity.agekey'
const STAGING = '.initializing'
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
type Envelope = { version: 1; hostRecipient: string; recipients: string[]; key: string }
type KeyMaterial = {
	raw: Uint8Array<ArrayBuffer>
	key: CryptoKey
	source: VaultUnlockSource
	hostRecipient: string
	recipients: readonly string[]
}

function missing(error: unknown): boolean {
	return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
}

async function optional<T>(read: () => Promise<T>): Promise<T | undefined> {
	try {
		return await read()
	} catch (error) {
		if (!missing(error)) throw error
		return undefined
	}
}

function namespaceFile(scope: string): string {
	return 'kv/' + scopeId(scope) + '/state.enc'
}

async function importKey(
	raw: Uint8Array<ArrayBuffer>,
	source: VaultUnlockSource,
	hostRecipient: string,
	recipients: readonly string[],
): Promise<KeyMaterial> {
	if (raw.length !== 32) throw new VaultError('INVALID_FORMAT', 'Invalid Vault key envelope.')
	return {
		raw,
		key: await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']),
		source,
		hostRecipient,
		recipients,
	}
}

async function encrypt(key: CryptoKey, path: string, bytes: Uint8Array): Promise<Uint8Array> {
	const iv = crypto.getRandomValues(new Uint8Array(12))
	const data = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv, additionalData: encoder.encode('pluxel.vault.v1/' + path) },
		key,
		Uint8Array.from(bytes),
	)
	const out = new Uint8Array(12 + data.byteLength)
	out.set(iv)
	out.set(new Uint8Array(data), 12)
	return out
}

function encryptState(key: CryptoKey, path: string, state: NamespaceState) {
	return encrypt(key, path, encoder.encode(JSON.stringify({ version: 1, ...state })))
}

async function decrypt(key: CryptoKey, path: string, bytes: Uint8Array): Promise<Uint8Array> {
	try {
		return new Uint8Array(
			await crypto.subtle.decrypt(
				{
					name: 'AES-GCM',
					iv: Uint8Array.from(bytes.subarray(0, 12)),
					additionalData: encoder.encode('pluxel.vault.v1/' + path),
				},
				key,
				Uint8Array.from(bytes.subarray(12)),
			),
		)
	} catch (cause) {
		throw new VaultError('DECRYPT_FAILED', 'Vault record authentication failed.', { cause })
	}
}

function assertState(input: unknown): NamespaceState {
	if (
		!input ||
		typeof input !== 'object' ||
		!('version' in input) ||
		input.version !== 1 ||
		!('kv' in input) ||
		!input.kv ||
		typeof input.kv !== 'object' ||
		Array.isArray(input.kv) ||
		!('revisions' in input) ||
		!input.revisions ||
		typeof input.revisions !== 'object' ||
		Array.isArray(input.revisions)
	)
		throw new VaultError('INVALID_FORMAT', 'Invalid Vault namespace snapshot.')
	if (Object.keys(input).some((name) => !['version', 'kv', 'revisions'].includes(name)))
		throw new VaultError('INVALID_FORMAT', 'Unknown Vault namespace field.')
	const state = emptyNamespace()
	for (const [k, rev] of Object.entries(input.revisions)) {
		validateKey(k)
		if (!Number.isSafeInteger(rev) || rev < 1)
			throw new VaultError('INVALID_FORMAT', 'Invalid Vault record revision.')
		state.revisions[k] = rev
	}
	for (const [k, val] of Object.entries(input.kv)) {
		if (!Object.hasOwn(state.revisions, k))
			throw new VaultError('INVALID_FORMAT', 'Missing Vault record revision.')
		state.kv[k] = freezeJson(cloneJson(val))
	}
	return state
}

export class VaultMount {
	material?: KeyMaterial
	constructor(
		private readonly fs: FsPromises,
		private readonly config: Extract<VaultServiceConfig, { backend: 'encrypted' }>,
	) {}

	async inspect() {
		const bytes = await optional(() => this.fs.readFile(ENVELOPE))
		const hostIdentity = await optional(() => this.fs.readFile(IDENTITY))
		if (!bytes && (await optional(() => this.fs.stat(ROOT))))
			throw new VaultError('INVALID_FORMAT', 'Vault mount has no key envelope.')
		return {
			envelope: bytes,
			hostIdentity: hostIdentity ? decoder.decode(hostIdentity) : undefined,
		}
	}

	async ensureIdentity(): Promise<string> {
		const bytes = await optional(() => this.fs.readFile(IDENTITY))
		if (bytes) return decoder.decode(bytes)
		const { generateIdentity } = await import('age-encryption')
		const identity = await generateIdentity()
		await writeFileAtomic(this.fs, IDENTITY, identity)
		return identity
	}

	private async envelope(
		material: KeyMaterial,
		recipients: readonly string[],
	): Promise<Uint8Array> {
		const { Encrypter } = await import('age-encryption')
		const enc = new Encrypter()
		const publicKeys = [...new Set(recipients)]
		for (const key of new Set([material.hostRecipient, ...publicKeys])) enc.addRecipient(key)
		const payload: Envelope = {
			version: 1,
			key: encodeBytes(material.raw),
			hostRecipient: material.hostRecipient,
			recipients: publicKeys,
		}
		return enc.encrypt(encoder.encode(JSON.stringify(payload)))
	}

	async open(): Promise<void> {
		if (this.material) return
		const { envelope, hostIdentity } = await this.inspect()
		const identities =
			this.config.deployIdentity
				?.split(/\r?\n/)
				.map((s) => s.trim())
				.filter((s) => s && !s.startsWith('#')) ?? []
		if (envelope) {
			const { Decrypter } = await import('age-encryption')
			const attempts: Array<[VaultUnlockSource, string[]]> = [
				['deploy', identities],
				['host', hostIdentity ? [hostIdentity] : []],
			]
			let failed: unknown
			for (const [source, keys] of attempts) {
				if (keys.length === 0) continue
				try {
					const d = new Decrypter()
					for (const k of keys) d.addIdentity(k)
					const plaintext = await d.decrypt(envelope)
					try {
						const payload: Envelope = JSON.parse(decoder.decode(plaintext))
						if (
							payload.version !== 1 ||
							typeof payload.key !== 'string' ||
							typeof payload.hostRecipient !== 'string' ||
							!Array.isArray(payload.recipients) ||
							!payload.recipients.every((r) => typeof r === 'string')
						)
							throw new Error('Invalid envelope fields')
						this.material = await importKey(
							Uint8Array.from(decodeBytes(payload.key)),
							source,
							payload.hostRecipient,
							payload.recipients,
						)
					} catch (cause) {
						throw new VaultError('INVALID_FORMAT', 'Invalid Vault envelope payload.', { cause })
					} finally {
						plaintext.fill(0)
					}
					return
				} catch (error) {
					if (error instanceof VaultError) throw error
					failed = error
				}
			}
			if (failed)
				throw new VaultError('DECRYPT_FAILED', 'Cannot decrypt Vault key envelope.', {
					cause: failed,
				})
			throw new VaultError('ACCESS_DENIED', 'Existing Vault requires a matching identity.')
		}
		const entries = await this.fs.readdir('.')
		if (
			entries.some(
				(name) =>
					name !== STAGING &&
					name !== IDENTITY &&
					!/^\.tmp\.identity\.agekey\.[0-9a-f-]{36}$/.test(name),
			)
		)
			throw new VaultError('INVALID_FORMAT', 'Cannot initialize a nonempty Vault directory.')
		const release = this.config.seed
			? await openRelease(this.config.seed, this.config.deployIdentity)
			: undefined
		const local = await this.ensureIdentity()

		// A single mount writer may retry an unpublished tree.
		await this.fs.rm(STAGING, { recursive: true, force: true })
		const { identityToRecipient } = await import('age-encryption')
		const recipients = await Promise.all(identities.map((k) => identityToRecipient(k)))
		const material = await importKey(
			crypto.getRandomValues(new Uint8Array(32)),
			'host',
			await identityToRecipient(local),
			recipients,
		)
		const staged = new Map<string, Uint8Array>()
		const stageFile = async (path: string, content: Uint8Array) => {
			const digest = sha256(content)
			await writeFileAtomic(this.fs, STAGING + '/' + path, content)
			staged.set(path, digest)
		}
		await stageFile('keys.age', await this.envelope(material, recipients))
		for (const [scope, state] of release?.namespaces ?? []) {
			const path = namespaceFile(scope)
			await stageFile(path, await encryptState(material.key, path, state))
		}
		for (const [scope, blobs] of release?.blobs ?? []) {
			for (const [name, b64] of blobs) {
				const path = blobFile(scope, name)
				await stageFile(path, await encrypt(material.key, path, decodeBytes(b64)))
			}
		}
		if (decoder.decode(await this.fs.readFile(IDENTITY)) !== local)
			throw new VaultError('IO', 'Vault identity failed read-back verification.')
		for (const [path, expected] of staged) {
			const actual = sha256(await this.fs.readFile(STAGING + '/' + path))
			if (!expected.every((byte, index) => byte === actual[index]))
				throw new VaultError('IO', 'Staged Vault failed read-back verification.')
		}
		await this.fs.rename(STAGING, ROOT)
		this.material = material
	}

	async rekey(recipients?: readonly string[]) {
		if (!this.material) throw new VaultError('MISSING_MOUNT', 'Vault is not open.')
		const keys = recipients ?? this.material.recipients
		await writeFileAtomic(this.fs, ENVELOPE, await this.envelope(this.material, keys))
		this.material.recipients = [...new Set(keys)]
	}

	async readState(scope: string) {
		const dir = ROOT + '/kv/' + scopeId(scope)
		const path = dir + '/state.enc'
		const bytes = await optional(() => this.fs.readFile(path))
		if (bytes || !(await optional(() => this.fs.stat(dir)))) return bytes
		// A concurrent first publish may have installed the directory between read and stat.
		const published = await optional(() => this.fs.readFile(path))
		if (!published)
			throw new VaultError('INVALID_FORMAT', 'Existing Vault namespace has no snapshot.')
		return published
	}
	async decodeState(scope: string, bytes: Uint8Array) {
		const plain = await decrypt(this.material!.key, namespaceFile(scope), bytes)
		try {
			return assertState(JSON.parse(decoder.decode(plain)))
		} catch (cause) {
			if (cause instanceof VaultError && cause.code === 'INVALID_FORMAT') throw cause
			throw new VaultError('INVALID_FORMAT', 'Invalid Vault namespace snapshot.', { cause })
		} finally {
			plain.fill(0)
		}
	}
	async putState(scope: string, state: NamespaceState) {
		const path = namespaceFile(scope)
		const bytes = await encryptState(this.material!.key, path, state)
		const dir = ROOT + '/kv/' + scopeId(scope)
		if (await optional(() => this.fs.stat(dir))) {
			await writeFileAtomic(this.fs, ROOT + '/' + path, bytes)
		} else {
			const stage = dir + '.initializing'
			await this.fs.rm(stage, { recursive: true, force: true })
			await writeFileAtomic(this.fs, stage + '/state.enc', bytes)
			await this.fs.rename(stage, dir)
		}
		return bytes
	}

	describeBlob(scope: string, name: string) {
		return ROOT + '/' + blobFile(scope, name)
	}
	async readBlob(scope: string, name: string) {
		const path = blobFile(scope, name)
		const bytes = await optional(() => this.fs.readFile(ROOT + '/' + path))
		return bytes && decrypt(this.material!.key, path, bytes)
	}
	async existsBlob(scope: string, name: string) {
		return !!(await optional(() => this.fs.stat(this.describeBlob(scope, name))))
	}
	async removeBlob(scope: string, name: string) {
		await optional(() => this.fs.unlink(this.describeBlob(scope, name)))
	}
	async putBlob(scope: string, name: string, bytes: Uint8Array) {
		const path = blobFile(scope, name)
		await writeFileAtomic(
			this.fs,
			ROOT + '/' + path,
			await encrypt(this.material!.key, path, bytes),
		)
	}
	async listBlobs(scope: string): Promise<string[]> {
		const found: string[] = []
		const collect = async (path: string, prefix: string): Promise<void> => {
			const entries = (await optional(() => this.fs.readdir(path))) ?? []
			for (const entry of entries) {
				if (entry.startsWith('b-') && entry.endsWith('.blob')) {
					const leaf = entry.slice(2, -5)
					if (leaf.length === 0 || leaf.length > 180)
						throw new VaultError('INVALID_FORMAT', 'Invalid Vault blob filename.')
					found.push(blobName(prefix + leaf))
				} else if (entry.startsWith('p-') && entry.length === 182) {
					await collect(path + '/' + entry, prefix + entry.slice(2))
				}
			}
		}
		await collect(ROOT + '/blobs/n-' + scopeId(scope), '')
		return found.sort()
	}
}
