import { sha256 } from '@noble/hashes/sha2.js'
import { dirname } from 'pathe'
import type { FsPromises } from '../fs/service'
import { syncFsDirectory } from '../fs/atomic'
import {
	ageRecipients,
	encryptAge,
	generateVaultDeployKey,
	MAX_IDENTITY_BYTES,
	parseAgeIdentities,
} from './age'
import { decodeBytes, encodeBytes, openRelease, type NamespaceState } from './archive'
import { blobFiles, decodeBlob, encryptBlob, maxBlobBytes, readBlobName } from './blob-format'
import { VaultError } from './error'
import {
	CIPHER_OVERHEAD,
	assertBytes,
	decrypt,
	encrypt,
	fileError,
	optionalFile,
	readBounded,
	replaceDirectory,
	sameBytes,
	temporaryFile,
	verifyWrite,
	writeDurably,
} from './files'
import { vaultLimits } from './options'
import { blobFile, scopeId, validateKey } from './paths'
import type { VaultConfig, VaultStatusError, VaultUnlockSource } from './types'
import { cloneJson, freezeJson } from './value'

const ROOT = 'mount'
const IDENTITY = 'identity.agekey'
const STAGING = '.initializing'
const ROTATION = '.rotation'
const PREVIOUS = '.previous'
const HOST_ROTATION = '.host-rekey'
const MAX_ENVELOPE_BYTES = 1024 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
type Envelope = { version: 1; hostRecipient: string | null; recipients: string[]; key: string }
type KeyMaterial = {
	raw: Uint8Array<ArrayBuffer>
	key: CryptoKey
	source: VaultUnlockSource
	hostRecipient: string | null
	recipients: readonly string[]
}

type StateRead = { stamp?: string; bytes?: Uint8Array; unchanged?: true }
type EncryptedConfig = Extract<VaultConfig, { backend: 'encrypted' }>

function namespaceFile(scope: string): string {
	return 'kv/' + scopeId(scope) + '/state.enc'
}

function temporaryIdentity(name: string): boolean {
	return name.startsWith('.tmp.' + IDENTITY + '.') && temporaryFile(name)
}

async function importKey(
	raw: Uint8Array<ArrayBuffer>,
	options: Omit<KeyMaterial, 'raw' | 'key'>,
): Promise<KeyMaterial> {
	try {
		if (raw.length !== 32) throw new VaultError('invalid_format', 'Invalid Vault key envelope.')
		return {
			...options,
			raw,
			key: await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']),
		}
	} catch (error) {
		raw.fill(0)
		throw error
	}
}

async function encryptState(
	key: CryptoKey,
	path: string,
	state: NamespaceState,
	limit: number,
): Promise<Uint8Array> {
	const plain = encoder.encode(JSON.stringify({ version: 1, ...state }))
	try {
		assertBytes(plain.byteLength, limit, 'namespace snapshot')
		return await encrypt(key, path, plain)
	} finally {
		plain.fill(0)
	}
}

function parseState(input: unknown, valueLimit: number): NamespaceState {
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
		Array.isArray(input.revisions) ||
		Object.keys(input).some((name) => !['version', 'kv', 'revisions'].includes(name))
	)
		throw new VaultError('invalid_format', 'Invalid Vault namespace snapshot.')
	const revisions: Record<string, number> = Object.create(null)
	const kv: Record<string, unknown> = Object.create(null)
	for (const [k, revision] of Object.entries(input.revisions)) {
		validateKey(k)
		if (!Number.isSafeInteger(revision) || revision < 1)
			throw new VaultError('invalid_format', 'Invalid Vault record revision.')
		revisions[k] = revision
	}
	for (const [k, value] of Object.entries(input.kv)) {
		if (!Object.hasOwn(revisions, k))
			throw new VaultError('invalid_format', 'Missing Vault record revision.')
		kv[k] = freezeJson(cloneJson(value, valueLimit))
	}
	return { kv, revisions }
}

function diagnostic(error: unknown, message: string): VaultStatusError {
	return error instanceof VaultError
		? { code: error.code, message: error.message }
		: { code: 'io', message }
}

export class VaultMount {
	private current?: KeyMaterial
	private envelopeDigest?: Uint8Array
	private seed?: Uint8Array
	private readonly localKeys: boolean
	private fallback?: VaultStatusError
	readonly limits: ReturnType<typeof vaultLimits>

	constructor(
		private readonly fs: FsPromises,
		config: EncryptedConfig,
		private readonly ensureDirectory: () => Promise<void>,
		private readonly ensureReplaceable: () => Promise<void>,
	) {
		this.seed = config.seed
		this.localKeys = config.hostIdentity !== false
		this.limits = vaultLimits(config.limits)
	}

	get material(): KeyMaterial | undefined {
		return this.current
	}

	get warning(): VaultStatusError | undefined {
		return this.fallback
	}

	private keyMaterial(): KeyMaterial {
		if (!this.current) throw new VaultError('access_denied', 'Vault is locked.')
		return this.current
	}

	close(): void {
		this.current?.raw.fill(0)
		this.current = undefined
		this.envelopeDigest = undefined
		this.seed = undefined
	}

	private readEnvelope(root = ROOT) {
		return readBounded(this.fs, root + '/keys.age', MAX_ENVELOPE_BYTES, 'key envelope')
	}

	private async hostIdentity(path = IDENTITY): Promise<string | undefined> {
		const bytes = await readBounded(this.fs, path, MAX_IDENTITY_BYTES, 'host identity')
		if (!bytes) return undefined
		try {
			const keys = parseAgeIdentities(decoder.decode(bytes))
			if (keys.length !== 1) throw new Error('Expected one local identity')
			await ageRecipients(keys)
			return keys[0]!
		} catch {
			throw new VaultError('invalid_config', 'Invalid Vault host identity file.')
		} finally {
			bytes.fill(0)
		}
	}

	async inspect(): Promise<{
		present: boolean
		hostIdentityPresent: boolean
		externalOnly: boolean
		error?: VaultStatusError
	}> {
		let present = false
		let hostIdentityPresent = false
		let error = this.fallback
		try {
			const root = await optionalFile(() => this.fs.stat(ROOT))
			const previous = root ? undefined : await optionalFile(() => this.fs.stat(PREVIOUS))
			present = Boolean(root || previous)
			if (present) {
				const envelope = await optionalFile(() =>
					this.fs.stat((root ? ROOT : PREVIOUS) + '/keys.age'),
				)
				if (!envelope?.isFile())
					throw new VaultError('invalid_format', 'Vault mount has no key envelope.')
			}
			hostIdentityPresent = !!(await this.hostIdentity())
			if (!this.localKeys && hostIdentityPresent)
				throw new VaultError(
					'invalid_config',
					'Remove the local identity from an external-only Vault.',
				)
		} catch (cause) {
			error = diagnostic(cause, 'Vault mount could not be inspected.')
		}
		return { present, hostIdentityPresent, externalOnly: !this.localKeys, error }
	}

	async ensureIdentity(signal?: AbortSignal): Promise<string> {
		if (!this.localKeys) throw new VaultError('read_only', 'Vault local identity is disabled.')
		const existing = await this.hostIdentity()
		if (existing) {
			const recipients = await ageRecipients([existing])
			return recipients[0]!
		}
		if (this.current) return this.rotateHostKey(signal)
		if (
			(await optionalFile(() => this.fs.stat(ROOT))) ||
			(await optionalFile(() => this.fs.stat(PREVIOUS)))
		)
			throw new VaultError(
				'access_denied',
				'Unlock the existing Vault to restore its local identity.',
			)
		const { privateKey, publicKey } = await generateVaultDeployKey()
		signal?.throwIfAborted()
		await this.ensureDirectory()
		await writeDurably(this.fs, IDENTITY, privateKey)
		return publicKey
	}

	private async createEnvelope(material: KeyMaterial): Promise<Uint8Array> {
		const recipients = [
			...new Set([
				...(material.hostRecipient ? [material.hostRecipient] : []),
				...material.recipients,
			]),
		]
		const payload: Envelope = {
			version: 1,
			key: encodeBytes(material.raw),
			hostRecipient: material.hostRecipient,
			recipients: [...material.recipients],
		}
		const plain = encoder.encode(JSON.stringify(payload))
		try {
			const bytes = await encryptAge(recipients, plain)
			assertBytes(bytes.byteLength, MAX_ENVELOPE_BYTES, 'key envelope')
			return bytes
		} finally {
			plain.fill(0)
		}
	}

	private async decryptEnvelope(
		envelope: Uint8Array,
		source: VaultUnlockSource,
		identities: readonly string[],
	): Promise<KeyMaterial> {
		const { Decrypter } = await import('age-encryption')
		const decryptor = new Decrypter()
		for (const identity of identities) decryptor.addIdentity(identity)
		const plain = await decryptor.decrypt(envelope).catch(() => {
			throw new VaultError('decrypt_failed', 'Cannot decrypt Vault key envelope.')
		})
		try {
			const payload: Envelope = JSON.parse(decoder.decode(plain))
			if (
				payload.version !== 1 ||
				typeof payload.key !== 'string' ||
				(payload.hostRecipient !== null && typeof payload.hostRecipient !== 'string') ||
				!Array.isArray(payload.recipients) ||
				!payload.recipients.every((recipient) => typeof recipient === 'string') ||
				Object.keys(payload).some(
					(field) => !['version', 'key', 'hostRecipient', 'recipients'].includes(field),
				)
			)
				throw new VaultError('invalid_format', 'Invalid Vault key envelope.')
			const { hostRecipient, recipients } = payload
			return await importKey(decodeBytes(payload.key) as Uint8Array<ArrayBuffer>, {
				source,
				hostRecipient,
				recipients,
			})
		} catch {
			throw new VaultError('invalid_format', 'Invalid Vault key envelope.')
		} finally {
			plain.fill(0)
		}
	}

	/** If a process stopped between renames, the last installed mount remains authoritative. */
	private async recoverMount(): Promise<void> {
		if (await optionalFile(() => this.fs.stat(PREVIOUS))) {
			if (!(await optionalFile(() => this.fs.stat(ROOT))))
				await replaceDirectory(this.fs, PREVIOUS, ROOT)
			else {
				if (!(await this.readEnvelope()))
					throw new VaultError('invalid_format', 'Vault rotation has an incomplete mount.')
				await this.fs.rm(PREVIOUS, { recursive: true, force: true })
				await syncFsDirectory(this.fs, '.')
			}
		}
		await optionalFile(() => this.fs.rm(ROTATION, { recursive: true, force: true }))
	}

	/** Complete a host-key replacement only for its already published envelope. */
	private async recoverHostKey(envelope: Uint8Array): Promise<void> {
		const staged = await this.readEnvelope(HOST_ROTATION)
		if (staged && sameBytes(sha256(staged), sha256(envelope))) {
			const candidate = HOST_ROTATION + '/' + IDENTITY
			if (await this.hostIdentity(candidate)) await replaceDirectory(this.fs, candidate, IDENTITY)
		}
		await optionalFile(() => this.fs.rm(HOST_ROTATION, { recursive: true, force: true }))
		await syncFsDirectory(this.fs, '.')
	}

	async open(identity?: string, signal?: AbortSignal): Promise<void> {
		if (this.current) return
		const deploy = parseAgeIdentities(identity)
		const deployRecipients = await ageRecipients(deploy)
		signal?.throwIfAborted()
		if (
			(await optionalFile(() => this.fs.stat(PREVIOUS))) ||
			(await optionalFile(() => this.fs.stat(ROTATION)))
		) {
			await this.ensureReplaceable()
			await this.recoverMount()
		}
		const envelope = await this.readEnvelope()
		if (envelope && (await optionalFile(() => this.fs.stat(HOST_ROTATION)))) {
			if (!this.localKeys)
				throw new VaultError(
					'invalid_config',
					'An external-only Vault must have no pending local key rotation.',
				)
			await this.recoverHostKey(envelope)
		}
		if (!this.localKeys && (await optionalFile(() => this.fs.stat(IDENTITY))))
			throw new VaultError(
				'invalid_config',
				'Remove the local identity from an external-only Vault.',
			)
		let local: string | undefined
		try {
			local = this.localKeys ? await this.hostIdentity() : undefined
		} catch (error) {
			if (!envelope || deploy.length === 0) throw error
			this.fallback = diagnostic(error, 'Vault local identity could not be read.')
		}
		if (envelope) {
			let material: KeyMaterial | undefined
			if (deploy.length > 0) {
				try {
					material = await this.decryptEnvelope(envelope, 'deploy', deploy)
				} catch (error) {
					if (!local || !(error instanceof VaultError) || error.code !== 'decrypt_failed')
						throw error
					this.fallback = {
						code: 'decrypt_failed',
						message: 'Deployment identity failed. Vault used its local identity.',
					}
				}
			}
			if (!material && local) material = await this.decryptEnvelope(envelope, 'host', [local])
			if (!material)
				throw new VaultError('access_denied', 'Existing Vault requires a matching identity.')
			try {
				signal?.throwIfAborted()
				for (const name of await this.fs.readdir('.')) {
					if (temporaryIdentity(name)) await optionalFile(() => this.fs.unlink(name))
					if (name === STAGING) await this.fs.rm(name, { recursive: true, force: true })
				}
			} catch (error) {
				material.raw.fill(0)
				throw error
			}
			this.envelopeDigest = sha256(envelope)
			this.current = material
			this.seed = undefined
			return
		}
		if (await optionalFile(() => this.fs.stat(ROOT)))
			throw new VaultError('invalid_format', 'Vault mount has no key envelope.')
		if (!this.localKeys && deploy.length === 0)
			throw new VaultError(
				'missing_identity',
				'An external-only Vault requires a deployment identity.',
			)
		const entries = (await optionalFile(() => this.fs.readdir('.'))) ?? []
		if (entries.some((name) => name !== STAGING && name !== IDENTITY && !temporaryIdentity(name)))
			throw new VaultError('invalid_format', 'Cannot initialize a nonempty Vault directory.')
		const release = this.seed ? await openRelease(this.seed, identity) : undefined
		const localPair = this.localKeys && !local ? await generateVaultDeployKey() : undefined
		const [existingRecipient] = local ? await ageRecipients([local]) : []
		const hostRecipient = existingRecipient ?? localPair?.publicKey ?? null
		const material = await importKey(crypto.getRandomValues(new Uint8Array(32)), {
			source: this.localKeys ? 'host' : 'deploy',
			hostRecipient,
			recipients: [...new Set(deployRecipients)],
		})
		try {
			const stagedEnvelope = await this.createEnvelope(material)
			signal?.throwIfAborted()
			await this.ensureDirectory()
			for (const entry of entries)
				if (temporaryIdentity(entry)) await optionalFile(() => this.fs.unlink(entry))
			await this.fs.rm(STAGING, { recursive: true, force: true })
			if (localPair) await writeDurably(this.fs, IDENTITY, localPair.privateKey)
			if (this.localKeys && (await this.hostIdentity()) !== (local ?? localPair?.privateKey))
				throw new VaultError('io', 'Vault identity failed read-back verification.')
			await this.stage(STAGING, 'keys.age', stagedEnvelope, MAX_ENVELOPE_BYTES)
			for (const [scope, state] of release?.namespaces ?? []) {
				for (const value of Object.values(state.kv)) cloneJson(value, this.limits.valueBytes)
				const path = namespaceFile(scope)
				const bytes = await encryptState(material.key, path, state, this.limits.namespaceBytes)
				await this.stage(STAGING, path, bytes, this.limits.namespaceBytes + CIPHER_OVERHEAD)
			}
			for (const [scope, blobs] of release?.blobs ?? []) {
				for (const [name, base64] of blobs) {
					const plain = decodeBytes(base64)
					try {
						assertBytes(plain.length, this.limits.blobBytes, 'blob')
						const path = blobFile(scope, name)
						const bytes = await encryptBlob(material.key, path, name, plain)
						await this.stage(STAGING, path, bytes, maxBlobBytes(this.limits.blobBytes))
					} finally {
						plain.fill(0)
					}
				}
			}
			await replaceDirectory(this.fs, STAGING, ROOT)
			this.envelopeDigest = sha256(stagedEnvelope)
			this.current = material
			this.seed = undefined
		} finally {
			if (this.current !== material) material.raw.fill(0)
		}
	}

	private stage(root: string, path: string, content: Uint8Array, maxBytes: number): Promise<void> {
		return verifyWrite(this.fs, root + '/' + path, content, maxBytes)
	}

	async rekey(recipients?: readonly string[], signal?: AbortSignal): Promise<void> {
		const current = this.keyMaterial()
		const oldEnvelope = await this.verifyEnvelope()
		const selected = recipients === undefined ? current.recipients : [...new Set(recipients)]
		const next = {
			...current,
			recipients: selected,
			hostRecipient: this.localKeys ? current.hostRecipient : null,
		}
		if (!next.hostRecipient && selected.length === 0)
			throw new VaultError(
				'invalid_config',
				'An external-only Vault needs at least one deployment recipient.',
			)
		if (
			selected.length === current.recipients.length &&
			selected.every((recipient, i) => recipient === current.recipients[i]) &&
			next.hostRecipient === current.hostRecipient &&
			recipients !== undefined
		)
			return
		const envelope = await this.createEnvelope(next)
		signal?.throwIfAborted()
		try {
			await writeDurably(this.fs, ROOT + '/keys.age', envelope)
			this.current = next
			this.envelopeDigest = sha256(envelope)
		} catch (error) {
			await this.confirmEnvelope(oldEnvelope, envelope, next)
			throw error
		}
	}

	async rotateHostKey(signal?: AbortSignal): Promise<string> {
		if (!this.localKeys) throw new VaultError('read_only', 'Vault local identity is disabled.')
		const current = this.keyMaterial()
		const oldEnvelope = await this.verifyEnvelope()
		const generated = await generateVaultDeployKey()
		const next = { ...current, hostRecipient: generated.publicKey }
		const envelope = await this.createEnvelope(next)
		signal?.throwIfAborted()
		await this.fs.rm(HOST_ROTATION, { recursive: true, force: true })
		await writeDurably(this.fs, HOST_ROTATION + '/' + IDENTITY, generated.privateKey)
		if ((await this.hostIdentity(HOST_ROTATION + '/' + IDENTITY)) !== generated.privateKey)
			throw new VaultError('io', 'Vault identity failed read-back verification.')
		await this.stage(HOST_ROTATION, 'keys.age', envelope, MAX_ENVELOPE_BYTES)
		try {
			await writeDurably(this.fs, ROOT + '/keys.age', envelope)
			this.current = next
			this.envelopeDigest = sha256(envelope)
			await this.recoverHostKey(envelope)
		} catch (error) {
			const published = await this.confirmEnvelope(oldEnvelope, envelope, next)
			await this.recoverHostKey(published ? envelope : oldEnvelope)
			throw error
		}
		return generated.publicKey
	}

	private async confirmEnvelope(
		old: Uint8Array,
		next: Uint8Array,
		nextMaterial: KeyMaterial,
	): Promise<boolean> {
		const bytes = await this.readEnvelope()
		if (sameBytes(bytes, next)) {
			this.current = nextMaterial
			this.envelopeDigest = sha256(next)
			return true
		}
		if (!sameBytes(bytes, old))
			throw new VaultError('io', 'Vault key envelope commit could not be confirmed.')
		return false
	}

	async hasState(scope: string): Promise<boolean> {
		return !!(await optionalFile(() => this.fs.stat(ROOT + '/' + namespaceFile(scope))))
	}

	async readState(scope: string, fingerprint?: string): Promise<StateRead> {
		const path = ROOT + '/' + namespaceFile(scope)
		let stat = await optionalFile(() => this.fs.stat(path))
		if (!stat && (await optionalFile(() => this.fs.stat(dirname(path))))) {
			stat = await optionalFile(() => this.fs.stat(path))
			if (!stat) throw new VaultError('invalid_format', 'Existing Vault namespace has no snapshot.')
		}
		if (!stat) return {}
		if (!stat.isFile()) throw new VaultError('invalid_format', 'Vault snapshot is not a file.')
		assertBytes(stat.size, this.limits.namespaceBytes + CIPHER_OVERHEAD, 'namespace ciphertext')
		// ZenFS can advance ctime when it persists atime on read.
		const stamp = `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeMs}`
		if (fingerprint === stamp) return { unchanged: true, stamp }
		const bytes = await optionalFile(() => this.fs.readFile(path))
		if (!bytes) throw new VaultError('invalid_format', 'Vault namespace snapshot disappeared.')
		assertBytes(bytes.length, this.limits.namespaceBytes + CIPHER_OVERHEAD, 'namespace ciphertext')
		return { bytes, stamp }
	}

	async decodeState(scope: string, bytes: Uint8Array): Promise<NamespaceState> {
		return this.decodeStateFile(namespaceFile(scope), bytes)
	}

	private async decodeStateFile(path: string, bytes: Uint8Array): Promise<NamespaceState> {
		const plain = await decrypt(this.keyMaterial().key, path, bytes)
		try {
			assertBytes(plain.length, this.limits.namespaceBytes, 'namespace snapshot')
			return parseState(JSON.parse(decoder.decode(plain)), this.limits.valueBytes)
		} catch (error) {
			if (error instanceof VaultError && error.code === 'invalid_format') throw error
			throw new VaultError('invalid_format', 'Invalid Vault namespace snapshot.')
		} finally {
			plain.fill(0)
		}
	}

	async putState(scope: string, state: NamespaceState, signal?: AbortSignal): Promise<Uint8Array> {
		const path = namespaceFile(scope)
		const bytes = await encryptState(
			this.keyMaterial().key,
			path,
			state,
			this.limits.namespaceBytes,
		)
		const dir = dirname(ROOT + '/' + path)
		const exists = await optionalFile(() => this.fs.stat(dir))
		signal?.throwIfAborted()
		if (exists) {
			await writeDurably(this.fs, ROOT + '/' + path, bytes)
		} else {
			const stage = dir + '.initializing'
			await this.fs.rm(stage, { recursive: true, force: true })
			await writeDurably(this.fs, stage + '/state.enc', bytes)
			await replaceDirectory(this.fs, stage, dir, ROOT + '/kv')
		}
		return bytes
	}

	private async locateBlob(scope: string, name: string): Promise<string | undefined> {
		const path = blobFile(scope, name)
		const stat = await optionalFile(() => this.fs.stat(ROOT + '/' + path))
		if (!stat) return undefined
		if (!stat.isFile()) throw new VaultError('invalid_format', 'Vault blob path is not a file.')
		return path
	}

	private async loadBlob(path: string): Promise<{ name: string; bytes: Uint8Array }> {
		const bytes = await readBounded(
			this.fs,
			ROOT + '/' + path,
			maxBlobBytes(this.limits.blobBytes),
			'blob ciphertext',
		)
		if (!bytes) throw new VaultError('invalid_format', 'Vault blob disappeared.')
		return decodeBlob(this.keyMaterial().key, path, bytes, this.limits.blobBytes)
	}

	async readBlob(scope: string, name: string): Promise<Uint8Array | undefined> {
		const path = await this.locateBlob(scope, name)
		if (!path) return undefined
		const { bytes } = await this.loadBlob(path)
		return bytes
	}

	async existsBlob(scope: string, name: string): Promise<boolean> {
		return !!(await this.locateBlob(scope, name))
	}

	async removeBlob(scope: string, name: string, signal?: AbortSignal): Promise<void> {
		const path = await this.locateBlob(scope, name)
		signal?.throwIfAborted()
		if (path) await this.removeBlobFile(path)
	}

	private async removeBlobFile(relative: string): Promise<void> {
		const path = ROOT + '/' + relative
		await optionalFile(() => this.fs.unlink(path))
		const dir = dirname(path)
		await syncFsDirectory(this.fs, dir)
		try {
			await this.fs.rmdir(dir)
			await syncFsDirectory(this.fs, dirname(dir))
		} catch (error) {
			if (!fileError(error, 'ENOTEMPTY', 'EEXIST', 'ENOENT')) throw error
		}
	}

	async putBlob(
		scope: string,
		name: string,
		bytes: Uint8Array,
		signal?: AbortSignal,
	): Promise<void> {
		assertBytes(bytes.byteLength, this.limits.blobBytes, 'blob')
		const path = blobFile(scope, name)
		const cipher = await encryptBlob(this.keyMaterial().key, path, name, bytes)
		signal?.throwIfAborted()
		await writeDurably(this.fs, ROOT + '/' + path, cipher)
	}

	async listBlobs(scope: string, signal?: AbortSignal): Promise<string[]> {
		const found = new Set<string>()
		for await (const path of blobFiles(this.fs, ROOT, 'blobs/n-' + scopeId(scope))) {
			signal?.throwIfAborted()
			found.add(await readBlobName(this.fs, ROOT, this.keyMaterial().key, path))
		}
		return [...found].sort()
	}

	private async verifyEnvelope(): Promise<Uint8Array> {
		const bytes = await this.readEnvelope()
		if (!bytes || !sameBytes(sha256(bytes), this.envelopeDigest))
			throw new VaultError('invalid_format', 'Vault key envelope changed outside the open mount.')
		return bytes
	}

	private async verifyLayout(): Promise<void> {
		for (const entry of await this.fs.readdir(ROOT, { withFileTypes: true })) {
			if (entry.isFile() && (entry.name === 'keys.age' || temporaryFile(entry.name))) continue
			if (entry.isDirectory() && (entry.name === 'kv' || entry.name === 'blobs')) continue
			throw new VaultError('invalid_format', 'Unexpected file in Vault mount.')
		}
	}

	private async *allNamespaces(): AsyncGenerator<string> {
		const entries = await optionalFile(() => this.fs.readdir(ROOT + '/kv', { withFileTypes: true }))
		for (const entry of entries ?? []) {
			if (entry.isDirectory() && /^[0-9a-f]{64}\.initializing$/.test(entry.name)) continue
			if (!entry.isDirectory() || !/^[0-9a-f]{64}$/.test(entry.name))
				throw new VaultError('invalid_format', 'Invalid Vault namespace path.')
			yield 'kv/' + entry.name + '/state.enc'
		}
	}

	private async *allBlobs(): AsyncGenerator<string> {
		const entries = await optionalFile(() =>
			this.fs.readdir(ROOT + '/blobs', { withFileTypes: true }),
		)
		for (const entry of entries ?? []) {
			if (!entry.isDirectory() || !/^n-[0-9a-f]{64}$/.test(entry.name))
				throw new VaultError('invalid_format', 'Invalid Vault blob scope path.')
			yield* blobFiles(this.fs, ROOT, 'blobs/' + entry.name)
		}
	}

	private async loadNamespace(path: string): Promise<NamespaceState> {
		for (const entry of await this.fs.readdir(ROOT + '/' + dirname(path), {
			withFileTypes: true,
		})) {
			if (!entry.isFile() || (entry.name !== 'state.enc' && !temporaryFile(entry.name)))
				throw new VaultError('invalid_format', 'Unexpected file in Vault namespace.')
		}
		const bytes = await readBounded(
			this.fs,
			ROOT + '/' + path,
			this.limits.namespaceBytes + CIPHER_OVERHEAD,
			'namespace ciphertext',
		)
		if (!bytes) throw new VaultError('invalid_format', 'Vault namespace snapshot is missing.')
		return this.decodeStateFile(path, bytes)
	}

	async verify(signal?: AbortSignal): Promise<{ namespaces: number; blobs: number }> {
		await this.verifyEnvelope()
		await this.verifyLayout()
		let namespaces = 0
		let blobs = 0
		for await (const path of this.allNamespaces()) {
			signal?.throwIfAborted()
			await this.loadNamespace(path)
			namespaces++
		}
		for await (const file of this.allBlobs()) {
			signal?.throwIfAborted()
			const { bytes } = await this.loadBlob(file)
			bytes.fill(0)
			blobs++
		}
		return { namespaces, blobs }
	}

	async rewrite(mode: 'rotate' | 'compact', signal?: AbortSignal): Promise<number> {
		await this.ensureReplaceable()
		await this.recoverMount()
		const oldEnvelope = await this.verifyEnvelope()
		await this.verifyLayout()
		const previous = this.keyMaterial()
		const next =
			mode === 'rotate'
				? await importKey(crypto.getRandomValues(new Uint8Array(32)), previous)
				: previous
		try {
			if (mode === 'rotate' && !this.localKeys) next.hostRecipient = null
			const envelope = mode === 'rotate' ? await this.createEnvelope(next) : oldEnvelope
			await this.fs.rm(ROTATION, { recursive: true, force: true })
			await this.stage(ROTATION, 'keys.age', envelope, MAX_ENVELOPE_BYTES)
			let removed = 0
			for await (const path of this.allNamespaces()) {
				signal?.throwIfAborted()
				const state = await this.loadNamespace(path)
				if (mode === 'compact') {
					for (const key of Object.keys(state.revisions)) {
						if (Object.hasOwn(state.kv, key)) continue
						delete state.revisions[key]
						removed++
					}
				}
				const bytes = await encryptState(next.key, path, state, this.limits.namespaceBytes)
				await this.stage(ROTATION, path, bytes, this.limits.namespaceBytes + CIPHER_OVERHEAD)
			}
			for await (const path of this.allBlobs()) {
				signal?.throwIfAborted()
				const { name, bytes } = await this.loadBlob(path)
				try {
					const cipher = await encryptBlob(next.key, path, name, bytes)
					await this.stage(ROTATION, path, cipher, maxBlobBytes(this.limits.blobBytes))
				} finally {
					bytes.fill(0)
				}
			}
			signal?.throwIfAborted()
			if (mode === 'compact' && removed === 0) {
				await this.fs.rm(ROTATION, { recursive: true, force: true })
				return 0
			}
			try {
				await replaceDirectory(this.fs, ROOT, PREVIOUS)
				await this.fs.rename(ROTATION, ROOT)
				this.current = next
				this.envelopeDigest = sha256(envelope)
				await syncFsDirectory(this.fs, '.')
			} catch (error) {
				await this.recoverMount()
				await this.confirmEnvelope(oldEnvelope, envelope, next)
				throw error
			}
			await this.fs.rm(PREVIOUS, { recursive: true, force: true })
			await syncFsDirectory(this.fs, '.')
			return removed
		} finally {
			if (previous !== this.current) previous.raw.fill(0)
			if (next !== this.current) next.raw.fill(0)
		}
	}
}
