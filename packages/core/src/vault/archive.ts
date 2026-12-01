import { formatPluginNodeReference, parsePluginNodeReference } from '../plugins/runtime/identity'
import { VaultError } from './error'
import { ownerNamespace, validateKey } from './paths'
import type { VaultReleaseRecord } from './types'
import { cloneJson, freezeJson } from './value'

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
	throw new VaultError('INVALID_FORMAT', 'Invalid Vault release record or format.')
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

function indexRelease(data: unknown): ReleaseData {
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
	const owners = new Map<string, string>()
	for (const row of data.records) {
		if (!row || typeof row !== 'object' || typeof row.owner !== 'string') invalid()
		let base = owners.get(row.owner)
		if (base === undefined) {
			const address = parsePluginNodeReference(row.owner)
			if (formatPluginNodeReference(address) !== row.owner) invalid()
			base = ownerNamespace(address)
			owners.set(row.owner, base)
		}
		if (row.namespace !== undefined) validateKey(row.namespace)
		const scope =
			row.namespace === undefined ? base : base + '~' + encodeURIComponent(row.namespace)
		validateKey(row.key)
		if (row.kind === 'kv') {
			if (!allowsFields(row, ['owner', 'namespace', 'key', 'kind', 'revision', 'value'])) invalid()
			if (!Number.isSafeInteger(row.revision) || row.revision < 1) invalid()
			const state = namespaces.get(scope) ?? emptyNamespace()
			if (Object.hasOwn(state.revisions, row.key)) invalid()
			state.revisions[row.key] = row.revision
			if (Object.hasOwn(row, 'value')) state.kv[row.key] = freezeJson(cloneJson(row.value))
			namespaces.set(scope, state)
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
		} else invalid()
	}
	return { namespaces, blobs }
}

/** Create an age release for embedding in the server bundle, in a trusted build step. */
export async function sealVault(
	records: readonly VaultReleaseRecord[],
	recipients: readonly string[],
): Promise<Uint8Array> {
	if (!Array.isArray(records) || recipients.length === 0)
		throw new VaultError('INVALID_CONFIG', 'Vault sealing requires records and age recipients.')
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
					...(row.kind === 'kv' ? ['revision', 'value'] : ['bytes']),
				])
			)
				invalid()
			const scope = {
				owner: formatPluginNodeReference(row.owner),
				namespace: row.namespace,
				key: row.key,
			}
			if (row.kind === 'blob') {
				if (!(row.bytes instanceof Uint8Array) || row.bytes.length > MAX_RELEASE_PLAIN_BYTES)
					invalid()
				return { ...scope, kind: 'blob', data: encodeBytes(row.bytes) }
			}
			if (row.kind !== 'kv') invalid()
			return {
				...scope,
				kind: 'kv',
				revision: row.revision,
				...(row.value === undefined ? {} : { value: cloneJson(row.value) }),
			}
		}),
	}
	indexRelease(release)
	const bytes = new TextEncoder().encode(JSON.stringify(release))
	if (bytes.byteLength > MAX_RELEASE_PLAIN_BYTES)
		throw new VaultError('INVALID_FORMAT', 'Vault release exceeds 16 MiB.')
	const selected = [...recipients]
	const { Encrypter } = await import('age-encryption')
	const enc = new Encrypter()
	for (const recipient of new Set(selected)) enc.addRecipient(recipient)
	const ciphertext = await enc.encrypt(bytes)
	if (ciphertext.length > MAX_RELEASE_CIPHER_BYTES)
		throw new VaultError('INVALID_FORMAT', 'Vault ciphertext exceeds size limit.')
	return ciphertext
}

export async function openRelease(ciphertext: Uint8Array, identity?: string): Promise<ReleaseData> {
	const identities = identity
		?.split(/\r?\n/)
		.map((s) => s.trim())
		.filter((s) => s && !s.startsWith('#'))
	if (!identities?.length)
		throw new VaultError('MISSING_IDENTITY', 'Vault release needs a deployment identity.')
	if (ciphertext.byteLength > MAX_RELEASE_CIPHER_BYTES)
		throw new VaultError('INVALID_FORMAT', 'Vault ciphertext exceeds size limit.')
	const { Decrypter } = await import('age-encryption')
	const dec = new Decrypter()
	let plain: Uint8Array
	try {
		for (const key of identities) dec.addIdentity(key)
		plain = await dec.decrypt(ciphertext)
	} catch (cause) {
		throw new VaultError('DECRYPT_FAILED', 'Cannot open Vault release with supplied identity.', {
			cause,
		})
	}
	try {
		if (plain.length > MAX_RELEASE_PLAIN_BYTES) invalid()
		return indexRelease(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain)))
	} catch (cause) {
		if (cause instanceof VaultError && cause.code === 'INVALID_FORMAT') throw cause
		throw new VaultError('INVALID_FORMAT', 'Invalid Vault release data.', { cause })
	} finally {
		plain.fill(0)
	}
}
