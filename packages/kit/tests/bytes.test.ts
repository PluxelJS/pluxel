import { expect, it, vi } from 'vitest'
import {
	ByteLimitError,
	discardBody,
	readBoundedBytes,
	readBoundedStream,
	readBoundedText,
} from '@pluxel/kit/bytes'

function streamed(chunks: readonly Uint8Array[], headers?: HeadersInit) {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk)
			controller.close()
		},
	})
	return { body, headers: new Headers(headers) }
}

it.each([null, '0', '1', '9', '12', 'wrong'])(
	'returns exact, independently owned bytes for a declared length of %s',
	async (length) => {
		const original = Uint8Array.of(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10)
		const response = streamed(
			[
				original.subarray(1, 2),
				new Uint8Array(),
				original.subarray(2, 8),
				original.subarray(8, 10),
			],
			length === null ? undefined : { 'content-length': length },
		)
		const result = await readBoundedBytes(response, 12)
		expect(result).toEqual(original.slice(1, 10))
		expect(result.buffer.byteLength).toBe(9)
		original.fill(0)
		expect(result[0]).toBe(1)
		expect(response.body.locked).toBe(false)
	},
)

it('coalesces tiny reads across page boundaries and preserves the final large read', async () => {
	const tiny = Array.from({ length: 225 }, (_, index) => new Uint8Array(800).fill(index))
	const last = new Uint8Array(128 * 1024).fill(236)
	const chunks = [...tiny, last]
	const size = tiny.length * 800 + last.byteLength
	const result = await readBoundedBytes(streamed(chunks), size)
	expect(result.byteLength).toBe(size)
	for (const [index] of tiny.entries()) {
		expect(result[index * 800]).toBe(index)
		expect(result[index * 800 + 799]).toBe(index)
	}
	expect(result.subarray(-last.byteLength).every((byte) => byte === 236)).toBe(true)
})

it.each(['identity', 'gzip'])(
	'checks declared %s size before the first pull and cancels once',
	async (encoding) => {
		const pull = vi.fn<() => void>()
		const cancel = vi.fn<() => void>()
		const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
		const response = {
			body,
			headers: new Headers({ 'content-length': '4194305', 'content-encoding': encoding }),
		}
		await expect(readBoundedBytes(response, 4194304)).rejects.toMatchObject({
			name: 'ByteLimitError',
			maxBytes: 4194304,
			actualBytes: 4194305,
		})
		expect(pull).not.toHaveBeenCalled()
		expect(cancel).toHaveBeenCalledOnce()
		expect(body.locked).toBe(false)
	},
)

it.each<HeadersInit>([
	{},
	{ 'content-length': '1' },
	{ 'content-length': '1', 'content-encoding': 'gzip' },
])('checks accumulated decoded bytes independently of %j', async (headers) => {
	const cancel = vi.fn<() => void>()
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.enqueue(Uint8Array.of(1, 2))
		},
		cancel,
	})
	await expect(readBoundedBytes({ body, headers: new Headers(headers) }, 3)).rejects.toMatchObject({
		name: 'ByteLimitError',
		maxBytes: 3,
		actualBytes: 4,
	})
	expect(cancel).toHaveBeenCalledOnce()
	expect(body.locked).toBe(false)
})

it('joins UTF-8 split across chunks and accounts in bytes', async () => {
	const text = '消息 👋'
	const bytes = new TextEncoder().encode(text)
	const chunks = Array.from(bytes, (value) => Uint8Array.of(value))
	await expect(readBoundedText(streamed(chunks), bytes.length)).resolves.toBe(text)
	await expect(readBoundedText(streamed(chunks), bytes.length - 1)).rejects.toThrow(ByteLimitError)
	await expect(readBoundedText(new Response(null), 0)).resolves.toBe('')
})

it('aborts a stalled read even when transport cancellation does not settle', async () => {
	const controller = new AbortController()
	const cause = new Error('stopped')
	const cancel = vi.fn<() => Promise<void>>(() => new Promise(() => {}))
	const body = new ReadableStream<Uint8Array>({ cancel })
	const pending = readBoundedStream(body, 4, controller.signal)
	controller.abort(cause)
	await expect(pending).rejects.toBe(cause)
	expect(cancel).toHaveBeenCalledOnce()
	expect(body.locked).toBe(false)
})

it('discards early failures and releases the reader when a stream errors', async () => {
	const cancel = vi.fn<() => void>()
	await expect(readBoundedStream(new ReadableStream({ cancel }), -1)).rejects.toThrow(RangeError)
	await expect(
		readBoundedStream(new ReadableStream({ cancel }), 1, AbortSignal.abort('stop')),
	).rejects.toBe('stop')
	discardBody({ body: new ReadableStream({ cancel }) })
	expect(cancel).toHaveBeenCalledTimes(3)
	const cause = new Error('reader')
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.error(cause)
		},
	})
	await expect(readBoundedStream(body, 1)).rejects.toBe(cause)
	expect(body.locked).toBe(false)
})
