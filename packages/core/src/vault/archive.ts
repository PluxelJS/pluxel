import { resolvePluginNodeAddress } from '../internal/plugin-target'
import { formatPluginNodeReference, parsePluginNodeReference } from '../plugins/runtime/identity'
import { VaultError } from './error'
import { checkVaultSignal } from './operation'
import { ownerNamespace, validateKey } from './paths'
import type { VaultOperationOptions, VaultReleaseMetadata, VaultReleaseRecord } from './types'
import { cloneJson, freezeJson } from './value'
import { ageRecipients, encryptAge, parseAgeIdentities } from './age'

import { MAX_RELEASE_PLAIN_BYTES, MAX_RELEASE_CIPHER_BYTES } from './options'
export type NamespaceState = { kv: Record<string, unknown>; revisions: Record<string, number> }
export type ReleaseData = {
	namespaces: Map<string, NamespaceState>
	blobs: Map<string, Map<string, string>>
}

export function emptyNamespace(): NamespaceState {
	return { kv: Object.create(null), revisions: Object.create(null) }
}

export function encodeBytes(bytes: Uint8Array): string {
	let str = ''
	for (let i = 0; i < bytes.length; i += 8192)
		str += String.fromCharCode(...bytes.subarray(i, i + 8192))
	return btoa(str)
}

export function decodeBytes(base64: string): Uint8Array {
	return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
}

function invalid(): never {
	throw new VaultError('invalid_format', 'Invalid Vault release record or format.')
}

function allowsFields(row: object, fields: readonly string[]): boolean {
	return Reflect.ownKeys(row).every((key) => {
		const descriptor = Object.getOwnPropertyDescriptor(row, key)!
		return (
			typeof key === 'string' &&
			fields.includes(key) &&
			descriptor.enumerable &&
			'value' in descriptor
		)
	})
}

function indexRelease(data: unknown, metadata?: VaultReleaseMetadata[]): ReleaseData {
	if (
		!data ||
		typeof data !== 'object' ||
		!('version' in data) ||
		data.version !== 1 ||
		!('kind' in data) ||
		data.kind !== 'pluxel.vault.release' ||
		!allowsFields(data, ['version', 'kind', 'records']) ||
		!('records' in data) ||
		!Array.isArray(data.records)
	)
		invalid()
	const namespaces = new Map<string, NamespaceState>()
	const blobs = new Map<string, Map<string, string>>()
	const owners = new Map<
		string,
		{ address: ReturnType<typeof parsePluginNodeReference>; base: string }
	>()
	for (const row of data.records) {
		if (!row || typeof row !== 'object' || typeof row.owner !== 'string') invalid()
		let owner = owners.get(row.owner)
		if (owner === undefined) {
			const address = parsePluginNodeReference(row.owner)
			if (formatPluginNodeReference(address) !== row.owner) invalid()
			owner = { address, base: ownerNamespace(address) }
			owners.set(row.owner, owner)
		}
		if (row.namespace !== undefined) validateKey(row.namespace)
		const scope =
			row.namespace === undefined
				? owner.base
				: owner.base + '~' + encodeURIComponent(row.namespace)
		validateKey(row.key)
		const location = metadata && {
			owner: owner.address,
			...(row.namespace === undefined ? {} : { namespace: row.namespace }),
			key: row.key,
		}
		if (row.kind === 'kv') {
			if (!allowsFields(row, ['owner', 'namespace', 'key', 'kind', 'revision', 'value'])) invalid()
			if (!Number.isSafeInteger(row.revision) || row.revision < 1) invalid()
			const state = namespaces.get(scope) ?? emptyNamespace()
			if (Object.hasOwn(state.revisions, row.key)) invalid()
			state.revisions[row.key] = row.revision
			const exists = Object.hasOwn(row, 'value')
			if (exists) state.kv[row.key] = freezeJson(cloneJson(row.value))
			namespaces.set(scope, state)
			if (location)
				metadata!.push(
					Object.freeze({ ...location, kind: exists ? 'kv' : 'kv-delete', revision: row.revision }),
				)
		} else if (row.kind === 'blob') {
			if (
				!allowsFields(row, ['owner', 'namespace', 'key', 'kind', 'data']) ||
				typeof row.data !== 'string' ||
				row.data.length % 4 ||
				!/^[A-Za-z0-9+/]*={0,2}$/.test(row.data) ||
				(row.data.endsWith('==') && !/[AQgw]==$/.test(row.data)) ||
				(row.data.endsWith('=') &&
					!row.data.endsWith('==') &&
					!/[AEIMQUYcgkosw048]=$/.test(row.data))
			)
				invalid()
			const names = blobs.get(scope) ?? new Map<string, string>()
			if (names.has(row.key)) invalid()
			names.set(row.key, row.data)
			blobs.set(scope, names)
			if (location) metadata!.push(Object.freeze({ ...location, kind: 'blob' }))
		} else invalid()
	}
	return { namespaces, blobs }
}

/** Create an age release for embedding in the server bundle, in a trusted build step. */
export async function sealVault(
	records: readonly VaultReleaseRecord[],
	recipients: readonly string[],
	options?: VaultOperationOptions,
): Promise<Uint8Array> {
	checkVaultSignal(options?.signal)
	if (!Array.isArray(records) || !Array.isArray(recipients) || recipients.length === 0)
		throw new VaultError('invalid_config', 'Vault sealing requires records and age recipients.')
	let estimatedBytes = 0
	const budget = <T>(row: T): T => {
		estimatedBytes += JSON.stringify(row).length + 1
		if (estimatedBytes > MAX_RELEASE_PLAIN_BYTES)
			throw new VaultError('invalid_format', 'Vault release exceeds 16 MiB.')
		return row
	}
	const release = {
		kind: 'pluxel.vault.release',
		version: 1,
		records: records.map((row) => {
			if (
				!row ||
				typeof row !== 'object' ||
				!allowsFields(row, [
					'owner',
					'namespace',
					'kind',
					'key',
					...(row.kind === 'kv'
						? ['revision', 'value']
						: row.kind === 'kv-delete'
							? ['revision']
							: ['bytes']),
				])
			)
				invalid()
			let ownerAddress
			try {
				ownerAddress = resolvePluginNodeAddress(row.owner)
			} catch {
				invalid()
			}
			const scope = {
				owner: formatPluginNodeReference(ownerAddress),
				namespace: row.namespace,
				key: row.key,
			}
			if (row.kind === 'blob') {
				if (!(row.bytes instanceof Uint8Array) || row.bytes.length > MAX_RELEASE_PLAIN_BYTES)
					invalid()
				return budget({ ...scope, kind: 'blob', data: encodeBytes(row.bytes) })
			}
			if (row.kind !== 'kv' && row.kind !== 'kv-delete') invalid()
			return budget({
				...scope,
				kind: 'kv',
				revision: row.revision,
				...(row.kind === 'kv' ? { value: cloneJson(row.value) } : {}),
			})
		}),
	}
	indexRelease(release)
	checkVaultSignal(options?.signal)
	const bytes = new TextEncoder().encode(JSON.stringify(release))
	try {
		if (bytes.byteLength > MAX_RELEASE_PLAIN_BYTES)
			throw new VaultError('invalid_format', 'Vault release exceeds 16 MiB.')
		const ciphertext = await encryptAge(recipients, bytes)
		checkVaultSignal(options?.signal)
		if (ciphertext.length > MAX_RELEASE_CIPHER_BYTES)
			throw new VaultError('invalid_format', 'Vault ciphertext exceeds size limit.')
		return ciphertext
	} finally {
		bytes.fill(0)
	}
}

export async function openRelease(
	ciphertext: Uint8Array,
	identity?: string,
	metadata?: VaultReleaseMetadata[],
	signal?: AbortSignal,
): Promise<ReleaseData> {
	checkVaultSignal(signal)
	const identities = parseAgeIdentities(identity)
	if (identities.length === 0)
		throw new VaultError('missing_identity', 'Vault release needs a deployment identity.')
	await ageRecipients(identities)
	checkVaultSignal(signal)
	if (!(ciphertext instanceof Uint8Array) || ciphertext.byteLength > MAX_RELEASE_CIPHER_BYTES)
		throw new VaultError('invalid_format', 'Vault ciphertext exceeds size limit.')
	const { Decrypter } = await import('age-encryption')
	checkVaultSignal(signal)
	const dec = new Decrypter()
	let plain: Uint8Array
	try {
		for (const key of identities) dec.addIdentity(key)
		plain = await dec.decrypt(ciphertext)
	} catch (cause) {
		throw new VaultError('decrypt_failed', 'Cannot open Vault release with supplied identity.', {
			cause,
		})
	}
	try {
		checkVaultSignal(signal)
		if (plain.length > MAX_RELEASE_PLAIN_BYTES) invalid()
		return indexRelease(
			JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain)),
			metadata,
		)
	} catch (cause) {
		if (cause instanceof VaultError && cause.code === 'invalid_format') throw cause
		if (signal?.aborted && Object.is(cause, signal.reason)) throw cause
		throw new VaultError('invalid_format', 'Invalid Vault release data.')
	} finally {
		plain.fill(0)
	}
}

/** Verify a sealed release and return only names, ownership and stored revisions. */
export async function inspectVaultRelease(
	ciphertext: Uint8Array,
	identity: string,
	options?: VaultOperationOptions,
): Promise<readonly VaultReleaseMetadata[]> {
	const metadata: VaultReleaseMetadata[] = []
	await openRelease(ciphertext, identity, metadata, options?.signal)
	return Object.freeze(metadata)
}
