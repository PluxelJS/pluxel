import type { FsPromises } from '../fs/service'
import { VaultError } from './error'
import {
	CIPHER_OVERHEAD,
	assertBytes,
	decrypt,
	encrypt,
	fileError,
	optionalFile,
	temporaryFile,
} from './files'
import { scopeId, validateKey } from './paths'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const MAX_NAME_BYTES = 512 * 3
const MAX_NAME_CIPHER_BYTES = MAX_NAME_BYTES + CIPHER_OVERHEAD
const HEADER_SIZE = 2
const HASH = /^[0-9a-f]{64}$/

export function maxBlobBytes(limit: number): number {
	return limit + CIPHER_OVERHEAD + MAX_NAME_CIPHER_BYTES + HEADER_SIZE
}

function headerLength(bytes: Uint8Array): number {
	const length = (bytes[0] ?? 0) * 256 + (bytes[1] ?? 0)
	if (length <= CIPHER_OVERHEAD || length > MAX_NAME_CIPHER_BYTES)
		throw new VaultError('INVALID_FORMAT', 'Invalid Vault blob name header.')
	return length
}

async function decodeName(key: CryptoKey, path: string, bytes: Uint8Array): Promise<string> {
	const decoded = await decrypt(key, path + '/name', bytes)
	try {
		const name = decoder.decode(decoded)
		validateKey(name)
		if (!path.endsWith('/' + scopeId(name) + '.blob')) throw new Error('Invalid logical blob name')
		return name
	} catch {
		throw new VaultError('INVALID_FORMAT', 'Vault blob name does not match its filename.')
	} finally {
		decoded.fill(0)
	}
}

export async function encryptBlob(
	key: CryptoKey,
	path: string,
	name: string,
	bytes: Uint8Array,
): Promise<Uint8Array> {
	const nameBytes = encoder.encode(name)
	try {
		const nameCipher = await encrypt(key, path + '/name', nameBytes)
		const body = await encrypt(key, path, bytes)
		const result = new Uint8Array(HEADER_SIZE + nameCipher.length + body.length)
		result[0] = nameCipher.length >>> 8
		result[1] = nameCipher.length & 255
		result.set(nameCipher, HEADER_SIZE)
		result.set(body, HEADER_SIZE + nameCipher.length)
		return result
	} finally {
		nameBytes.fill(0)
	}
}

export async function decodeBlob(
	key: CryptoKey,
	path: string,
	bytes: Uint8Array,
	limit: number,
): Promise<{ name: string; bytes: Uint8Array }> {
	const bodyAt = HEADER_SIZE + headerLength(bytes)
	if (bytes.length < bodyAt + CIPHER_OVERHEAD)
		throw new VaultError('INVALID_FORMAT', 'Vault blob is incomplete.')
	assertBytes(bytes.length - bodyAt, limit + CIPHER_OVERHEAD, 'blob')
	const name = await decodeName(key, path, bytes.subarray(HEADER_SIZE, bodyAt))
	return { name, bytes: await decrypt(key, path, bytes.subarray(bodyAt)) }
}

export async function readBlobName(
	fs: FsPromises,
	root: string,
	key: CryptoKey,
	path: string,
): Promise<string> {
	await using handle = await fs.open(root + '/' + path, 'r')
	const stat = await handle.stat()
	if (!stat.isFile()) throw new VaultError('INVALID_FORMAT', 'Vault blob is not a file.')
	const header = new Uint8Array(HEADER_SIZE)
	const headerRead = await handle.read(header, 0, header.length, 0)
	if (headerRead.bytesRead !== header.length)
		throw new VaultError('INVALID_FORMAT', 'Vault blob is incomplete.')
	const length = headerLength(header)
	if (stat.size < HEADER_SIZE + length + CIPHER_OVERHEAD)
		throw new VaultError('INVALID_FORMAT', 'Vault blob is incomplete.')
	const bytes = new Uint8Array(length)
	const nameRead = await handle.read(bytes, 0, length, HEADER_SIZE)
	if (nameRead.bytesRead !== length)
		throw new VaultError('INVALID_FORMAT', 'Vault blob is incomplete.')
	return decodeName(key, path, bytes)
}

/** Enumerate encrypted blobs stored under a single scope directory. */
export async function* blobFiles(
	fs: FsPromises,
	root: string,
	directory: string,
): AsyncGenerator<string> {
	const entries = await optionalFile(() =>
		fs.readdir(root + '/' + directory, { withFileTypes: true }),
	).catch((error: unknown) => {
		if (fileError(error, 'ENOTDIR'))
			throw new VaultError('INVALID_FORMAT', 'Vault blob scope is not a directory.')
		throw error
	})
	for (const entry of entries ?? []) {
		const name = entry.name
		if (temporaryFile(name)) continue
		if (entry.isFile() && name.endsWith('.blob') && HASH.test(name.slice(0, -5))) {
			yield directory + '/' + name
			continue
		}
		throw new VaultError('INVALID_FORMAT', 'Invalid Vault blob path.')
	}
}
