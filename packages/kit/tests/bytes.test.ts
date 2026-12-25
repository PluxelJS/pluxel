import { expect, it, vi } from 'vitest'
import {
	ByteLimitError,
	discardBody,
	readBoundedBytes,
	readBoundedStream,
	readBoundedText,
	type BodySource,
	type ReadBoundedOptions,
	type ResponseBody,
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
			code: 'byte_limit_exceeded',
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
		code: 'byte_limit_exceeded',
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
	const pending = readBoundedStream(body, 4, { signal: controller.signal })
	controller.abort(cause)
	await expect(pending).rejects.toBe(cause)
	expect(cancel).toHaveBeenCalledOnce()
	expect(body.locked).toBe(false)
})

it('fast-fails on expectedBytes above maxBytes before pulling and respects content-length', async () => {
	const streamPull = vi.fn<() => void>()
	const streamCancel = vi.fn<() => void>()
	const streamBody = new ReadableStream<Uint8Array>(
		{ pull: streamPull, cancel: streamCancel },
		{ highWaterMark: 0 },
	)
	const options: ReadBoundedOptions = { expectedBytes: 5 }
	await expect(readBoundedStream(streamBody, 4, options)).rejects.toMatchObject({
		name: 'ByteLimitError',
		code: 'byte_limit_exceeded',
		maxBytes: 4,
		actualBytes: 5,
	})
	expect(streamPull).not.toHaveBeenCalled()
	expect(streamCancel).toHaveBeenCalledOnce()
	expect(streamBody.locked).toBe(false)

	const bytesPull = vi.fn<() => void>()
	const bytesCancel = vi.fn<() => void>()
	const response: ResponseBody = {
		body: new ReadableStream<Uint8Array>(
			{ pull: bytesPull, cancel: bytesCancel },
			{ highWaterMark: 0 },
		),
		headers: new Headers(),
	}
	await expect(readBoundedBytes(response, 4, { expectedBytes: 9 })).rejects.toMatchObject({
		name: 'ByteLimitError',
		code: 'byte_limit_exceeded',
		maxBytes: 4,
		actualBytes: 9,
	})
	expect(bytesPull).not.toHaveBeenCalled()
	expect(bytesCancel).toHaveBeenCalledOnce()

	const oversizedHeaderCancel = vi.fn<() => void>()
	const oversizedHeaderResponse: ResponseBody = {
		body: new ReadableStream<Uint8Array>({ cancel: oversizedHeaderCancel }, { highWaterMark: 0 }),
		headers: new Headers({ 'content-length': '10' }),
	}
	await expect(
		readBoundedBytes(oversizedHeaderResponse, 4, { expectedBytes: 2 }),
	).rejects.toMatchObject({
		name: 'ByteLimitError',
		code: 'byte_limit_exceeded',
		maxBytes: 4,
		actualBytes: 10,
	})
	expect(oversizedHeaderCancel).toHaveBeenCalledOnce()

	const textCancel = vi.fn<() => void>()
	await expect(
		readBoundedText(
			{
				body: new ReadableStream<Uint8Array>({ cancel: textCancel }, { highWaterMark: 0 }),
				headers: new Headers(),
			},
			4,
			{ expectedBytes: 6 },
		),
	).rejects.toMatchObject({
		name: 'ByteLimitError',
		code: 'byte_limit_exceeded',
		maxBytes: 4,
		actualBytes: 6,
	})
	expect(textCancel).toHaveBeenCalledOnce()
})

it('supports options.signal abort on readBoundedBytes and readBoundedText', async () => {
	const cause = new Error('cancelled')
	const bytesCancel = vi.fn<() => void>()
	const controller = new AbortController()
	const pendingBytes = readBoundedBytes(
		{ body: new ReadableStream<Uint8Array>({ cancel: bytesCancel }), headers: new Headers() },
		16,
		{ signal: controller.signal },
	)
	controller.abort(cause)
	await expect(pendingBytes).rejects.toBe(cause)
	expect(bytesCancel).toHaveBeenCalledOnce()

	const textCancel = vi.fn<() => void>()
	await expect(
		readBoundedText(
			{ body: new ReadableStream<Uint8Array>({ cancel: textCancel }), headers: new Headers() },
			16,
			{ signal: AbortSignal.abort(cause) },
		),
	).rejects.toBe(cause)
	expect(textCancel).toHaveBeenCalledOnce()
})

it('uses options.expectedBytes as a non-authoritative single-buffer hint and exposes ByteLimitError.code', async () => {
	const error = new ByteLimitError(4, 8)
	expect(error).toBeInstanceOf(RangeError)
	expect(error.code).toBe('byte_limit_exceeded')
	expect(error._tag).toBe('ByteLimitError')

	const payload = Uint8Array.of(10, 20, 30, 40)
	const source: BodySource = streamed([payload.subarray(0, 2), payload.subarray(2, 4)])
	const bytes = await readBoundedStream(source.body, 8, { expectedBytes: 4 })
	expect(bytes).toEqual(payload)
	expect(bytes.buffer.byteLength).toBe(4)
})

it('discards early failures and releases the reader when a stream errors', async () => {
	const cancel = vi.fn<() => void>()
	await expect(readBoundedStream(new ReadableStream({ cancel }), -1)).rejects.toThrow(RangeError)
	await expect(
		readBoundedStream(new ReadableStream({ cancel }), 1, { signal: AbortSignal.abort('stop') }),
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
