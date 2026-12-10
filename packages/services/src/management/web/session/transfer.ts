import { RUNTIME_SESSION_RPC_PAYLOAD_BUDGET_BYTES } from './limits'

// A byte chunk remains below the regular RPC payload budget after base64 encoding.
const CHUNK_BYTES = RUNTIME_SESSION_RPC_PAYLOAD_BUDGET_BYTES / 4

export class ManagementPayloadLimitError extends RangeError {
	override readonly name = 'ManagementPayloadLimitError'
	readonly code = 'management_payload_limit'

	constructor(label: string, limit: number) {
		super(`${label} exceeds the Management transfer limit of ${limit} bytes`)
	}
}

export function streamManagementBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
	let offset = 0
	return new ReadableStream({
		pull(controller) {
			if (offset === bytes.byteLength) {
				controller.close()
				return
			}
			const next = bytes.subarray(offset, offset + CHUNK_BYTES)
			offset += next.byteLength
			controller.enqueue(next)
		},
	})
}

export async function readManagementBytes(
	stream: ReadableStream<unknown>,
	limit: number,
	label: string,
	signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
	const reader = stream.getReader()
	const cancel = (): void => {
		void reader.cancel().catch(() => {})
	}
	signal?.addEventListener('abort', cancel, { once: true })
	const chunks: Uint8Array[] = []
	let length = 0
	let ended = false
	try {
		signal?.throwIfAborted()
		while (true) {
			const item = await reader.read()
			signal?.throwIfAborted()
			if (item.done) {
				ended = true
				break
			}
			const chunk = item.value
			if (
				!(chunk instanceof Uint8Array) ||
				chunk.byteLength === 0 ||
				chunk.byteLength > CHUNK_BYTES ||
				(chunks.length > 0 && chunks[chunks.length - 1]!.byteLength !== CHUNK_BYTES)
			)
				throw new TypeError(`${label} contains an invalid byte chunk`)
			length += chunk.byteLength
			if (length > limit) throw new ManagementPayloadLimitError(label, limit)
			chunks.push(chunk)
		}
	} finally {
		signal?.removeEventListener('abort', cancel)
		if (!ended) cancel()
		reader.releaseLock()
	}
	const bytes = new Uint8Array(length)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	return bytes
}
