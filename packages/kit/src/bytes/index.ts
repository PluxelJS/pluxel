export interface BodySource {
	readonly body: ReadableStream<Uint8Array> | null
}

export interface ResponseBody extends BodySource {
	readonly headers: Headers
}

export interface ReadBoundedOptions {
	/** Abort the read and cancel the underlying stream with `signal.reason`. */
	readonly signal?: AbortSignal | undefined
	/** Optional size hint in bytes. Fast-fails with `ByteLimitError` when greater than `maxBytes`. */
	readonly expectedBytes?: number | undefined
}

export class ByteLimitError extends RangeError {
	readonly _tag = 'ByteLimitError'
	override readonly name = 'ByteLimitError'
	readonly code = 'byte_limit_exceeded' as const

	readonly maxBytes: number
	readonly actualBytes: number

	constructor(maxBytes: number, actualBytes: number) {
		super('Response body exceeds the byte limit')
		this.maxBytes = maxBytes
		this.actualBytes = actualBytes
	}
}

/** Drop an unused HTTP response without waiting for a possibly stalled cancellation. */
export function discardBody(response: BodySource): void {
	void response.body?.cancel().catch(() => {})
}

/**
 * Consume decoded bytes with at most one outstanding read. Size hints are never
 * authoritative. A known body fills one buffer. Unknown lengths are joined once
 * at EOF, coalescing tiny reads into pages to bound retained chunk references.
 */
export async function readBoundedStream(
	body: ReadableStream<Uint8Array> | null,
	maxBytes: number,
	options: ReadBoundedOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
	const { signal, expectedBytes } = options
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
		discardBody({ body })
		throw new RangeError('Invalid byte limit')
	}
	if (signal?.aborted) {
		discardBody({ body })
		signal.throwIfAborted()
	}
	if (expectedBytes !== undefined && expectedBytes > maxBytes) {
		discardBody({ body })
		throw new ByteLimitError(maxBytes, expectedBytes)
	}
	if (!body) return new Uint8Array()
	const reader = body.getReader()
	const cancel = () => void reader.cancel().catch(() => {})
	signal?.addEventListener('abort', cancel, { once: true })
	let complete = false
	try {
		const chunks: Uint8Array[] = []
		let page: Uint8Array<ArrayBuffer> | undefined
		let used = 0
		let size = 0
		for (;;) {
			const chunk = await reader.read()
			signal?.throwIfAborted()
			if (chunk.done) {
				complete = true
				break
			}
			const { value } = chunk
			if (value.byteLength === 0) continue
			const nextSize = size + value.byteLength
			if (nextSize > maxBytes) throw new ByteLimitError(maxBytes, nextSize)
			if (page && used + value.byteLength > page.byteLength) {
				chunks.push(page.subarray(0, used))
				page = undefined
				used = 0
			}
			if (
				size === 0 &&
				expectedBytes !== undefined &&
				Number.isSafeInteger(expectedBytes) &&
				expectedBytes >= nextSize &&
				expectedBytes <= 16 * 1024 * 1024
			) {
				page = new Uint8Array(expectedBytes)
			} else if (!page && chunks.length >= 64 && value.byteLength < 1024) {
				page = new Uint8Array(Math.min(maxBytes - size, 64 * 1024))
			}
			if (page) {
				page.set(value, used)
				used += value.byteLength
			} else {
				chunks.push(value)
			}
			size = nextSize
		}
		if (page && chunks.length === 0 && used === page.byteLength) return page
		if (page) chunks.push(page.subarray(0, used))
		const bytes = new Uint8Array(size)
		let offset = 0
		for (const chunk of chunks) {
			bytes.set(chunk, offset)
			offset += chunk.byteLength
		}
		return bytes
	} finally {
		signal?.removeEventListener('abort', cancel)
		if (!complete && !signal?.aborted) cancel()
		reader.releaseLock()
	}
}

export function readBoundedBytes(
	response: ResponseBody,
	maxBytes: number,
	options: ReadBoundedOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
	const { signal, expectedBytes: hintedBytes } = options
	const length = response.headers.get('content-length')
	const declared = length !== null && /^\d+$/u.test(length) ? Number(length) : undefined
	// Fetch exposes decoded chunks. Enforce the advertised limit too, but
	// only use Content-Length as an allocation hint for identity encoding.
	const encoding = response.headers.get('content-encoding')
	const encoded = encoding && encoding.toLowerCase() !== 'identity'
	const expectedBytes =
		declared !== undefined && declared > maxBytes
			? declared
			: (hintedBytes ?? (encoded ? undefined : declared))
	return readBoundedStream(response.body, maxBytes, { signal, expectedBytes })
}

const utf8 = new TextDecoder()

export async function readBoundedText(
	response: ResponseBody,
	maxBytes: number,
	options?: ReadBoundedOptions,
): Promise<string> {
	return utf8.decode(await readBoundedBytes(response, maxBytes, options))
}
