import { expectTypeOf, test } from 'vitest'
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

test('bytes exports BodySource, ResponseBody, ReadBoundedOptions, and ByteLimitError.code', () => {
	expectTypeOf<Response>().toExtend<ResponseBody>()
	expectTypeOf<ResponseBody>().toExtend<BodySource>()
	expectTypeOf(new ByteLimitError(10, 20).code).toEqualTypeOf<'byte_limit_exceeded'>()

	const options: ReadBoundedOptions = {
		signal: new AbortController().signal,
		expectedBytes: 128,
	}
	const response = new Response('ok')
	discardBody(response)
	expectTypeOf(readBoundedStream(response.body, 16, options)).toEqualTypeOf<
		Promise<Uint8Array<ArrayBuffer>>
	>()
	expectTypeOf(readBoundedBytes(response, 16, options)).toEqualTypeOf<
		Promise<Uint8Array<ArrayBuffer>>
	>()
	expectTypeOf(readBoundedText(response, 16, options)).toEqualTypeOf<Promise<string>>()

	const signal = new AbortController().signal
	// @ts-expect-error options object is required instead of positional AbortSignal
	void readBoundedStream(response.body, 16, signal)
	// @ts-expect-error options object is required instead of positional AbortSignal
	void readBoundedBytes(response, 16, signal)
	// @ts-expect-error options object is required instead of positional AbortSignal
	void readBoundedText(response, 16, signal)
})
