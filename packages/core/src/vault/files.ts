import { sha256 } from '@noble/hashes/sha2.js'
import { syncFsDirectory, writeFileAtomic } from '../fs/atomic'
import type { FsPromises } from '../fs/service'
import { VaultError } from './error'

export const CIPHER_OVERHEAD: number = 12 + 16

export function fileError(error: unknown, ...codes: string[]): boolean {
	return (
		!!error &&
		typeof error === 'object' &&
		'code' in error &&
		typeof error.code === 'string' &&
		codes.includes(error.code)
	)
}

export async function optionalFile<T>(read: () => Promise<T>): Promise<T | undefined> {
	try {
		return await read()
	} catch (error) {
		if (!fileError(error, 'ENOENT')) throw error
		return undefined
	}
}

export function assertBytes(bytes: number, maxBytes: number, kind: string): void {
	if (bytes > maxBytes)
		throw new VaultError('invalid_format', 'Vault ' + kind + ' exceeds its size limit.')
}

export async function readBounded(
	fs: FsPromises,
	path: string,
	maxBytes: number,
	kind: string,
): Promise<Uint8Array | undefined> {
	const stat = await optionalFile(() => fs.stat(path))
	if (!stat) return undefined
	if (!stat.isFile()) throw new VaultError('invalid_format', 'Vault ' + kind + ' is not a file.')
	assertBytes(stat.size, maxBytes, kind)
	const bytes = await optionalFile(() => fs.readFile(path))
	if (bytes) assertBytes(bytes.byteLength, maxBytes, kind)
	return bytes
}

/** Compare aligned four-byte blocks without a full-size copy or a per-byte callback. */
export function sameBytes(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
	if (a === b) return true
	if (!a || !b || a.byteLength !== b.byteLength) return false
	const left = new DataView(a.buffer, a.byteOffset, a.byteLength)
	const right = new DataView(b.buffer, b.byteOffset, b.byteLength)
	let i = 0
	for (; i + 4 <= a.byteLength; i += 4) {
		if (left.getUint32(i) !== right.getUint32(i)) return false
	}
	for (; i < a.byteLength; i++) {
		if (a[i] !== b[i]) return false
	}
	return true
}

export function writeDurably(
	fs: FsPromises,
	path: string,
	value: Uint8Array | string,
): Promise<void> {
	return writeFileAtomic(fs, path, value, { durable: true })
}

export async function verifyWrite(
	fs: FsPromises,
	path: string,
	value: Uint8Array,
	maxBytes: number,
): Promise<void> {
	const expected = sha256(value)
	await writeDurably(fs, path, value)
	const stored = await readBounded(fs, path, maxBytes, 'staged ciphertext')
	if (!stored || !sameBytes(expected, sha256(stored)))
		throw new VaultError('io', 'Staged Vault failed read-back verification.')
}

export async function replaceDirectory(
	fs: FsPromises,
	from: string,
	to: string,
	parent = '.',
): Promise<void> {
	await fs.rename(from, to)
	await syncFsDirectory(fs, parent)
}

export function temporaryFile(name: string): boolean {
	return /^\.tmp\..+\.[0-9a-f-]{36}$/.test(name)
}

const encoder = new TextEncoder()

function cryptoBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	return bytes.buffer instanceof ArrayBuffer
		? (bytes as Uint8Array<ArrayBuffer>)
		: Uint8Array.from(bytes)
}

export async function encrypt(
	key: CryptoKey,
	path: string,
	bytes: Uint8Array,
): Promise<Uint8Array> {
	const iv = crypto.getRandomValues(new Uint8Array(12))
	const input = cryptoBytes(bytes)
	try {
		const data = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv, additionalData: encoder.encode('pluxel.vault.v1/' + path) },
			key,
			input,
		)
		const out = new Uint8Array(12 + data.byteLength)
		out.set(iv)
		out.set(new Uint8Array(data), 12)
		return out
	} finally {
		if (input !== bytes) input.fill(0)
	}
}

export async function decrypt(
	key: CryptoKey,
	path: string,
	bytes: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
	try {
		const input = cryptoBytes(bytes)
		return new Uint8Array(
			await crypto.subtle.decrypt(
				{
					name: 'AES-GCM',
					iv: input.subarray(0, 12),
					additionalData: encoder.encode('pluxel.vault.v1/' + path),
				},
				key,
				input.subarray(12),
			),
		)
	} catch {
		throw new VaultError('decrypt_failed', 'Vault record authentication failed.')
	}
}
