import type { FsService } from '../fs/service'

export const MAX_DOCUMENT_BYTES: number = 8 * 1024 * 1024
const encoder = new TextEncoder()

/** Borrowed storage for Host-owned config/state documents. The provider owns backend closure. */
export interface HostDocumentStorage {
	/** Read UTF-8 text including its BOM. Only a missing document returns undefined. */
	getText(key: string): Promise<string | undefined>
	/** Commit well-formed Unicode text atomically. Readers observe the previous or complete new document. */
	put(key: string, value: string): Promise<void>
	/** Only existence is required; providers may return their existing file metadata. */
	stat(key: string): Promise<object | undefined>
	/** Observe external changes, optionally limited to one key. A recovered read notifies even
	 * when the bytes match the previous successful read. Local puts need not notify. */
	subscribe?(
		listener: () => void,
		options?: Readonly<{ key: string; onError?: (error: unknown) => void }>,
	): () => void
}

/** Core can acquire a writable document namespace before opening a mutable Store. */
export interface CoreDocumentStorage extends HostDocumentStorage {
	requireWritable?(): Promise<void>
}

export type HostPersistenceRetention = 'session' | 'declared-durable' | 'unknown'

/** Document namespaces provided for a Host deployment. */
export interface HostDocumentProvider {
	open(namespace: string, maxBytes?: number): HostDocumentStorage
	retention(namespace: string): HostPersistenceRetention
}

/** Root-owned documents and the file capability, when the Host supplies one. */
export type CoreStorage = Readonly<{
	documents: HostDocumentProvider
	files?: FsService
}>

export function assertDocumentKey(key: string): void {
	if (
		typeof key !== 'string' ||
		key.length === 0 ||
		key.length > 16_384 ||
		key.includes('\\') ||
		key.includes('\0') ||
		/^[A-Za-z]:/.test(key) ||
		key.split('/').some((part) => part === '' || part === '.' || part === '..')
	)
		throw new TypeError('[core.storage] document key must be a canonical relative file path')
}

function documentTooLarge(maxBytes: number): RangeError {
	return new RangeError(`[core.storage] document exceeds ${maxBytes} UTF-8 bytes`)
}

function assertDocumentInput(text: string, maxBytes: number): void {
	if (typeof text !== 'string')
		throw new TypeError('[core.storage] document content must be a string')
	if (text.length > maxBytes) throw documentTooLarge(maxBytes)
	if (!text.isWellFormed())
		throw new TypeError('[core.storage] document content contains an unpaired UTF-16 surrogate')
}

export function encodeDocumentText(text: string, maxBytes: number): Uint8Array {
	assertDocumentInput(text, maxBytes)
	const bytes = encoder.encode(text)
	if (bytes.byteLength > maxBytes) throw documentTooLarge(maxBytes)
	return bytes
}

export function assertDocumentBudget(text: string, maxBytes: number): void {
	assertDocumentInput(text, maxBytes)
	if (exceedsUtf8Budget(text, maxBytes)) throw documentTooLarge(maxBytes)
}

export function exceedsUtf8Budget(text: string, maxBytes: number): boolean {
	// UTF-8 uses one to three bytes per code unit, averaged across surrogate pairs.
	if (text.length > maxBytes) return true
	if (text.length * 3 <= maxBytes) return false
	return encoder.encode(text).byteLength > maxBytes
}
