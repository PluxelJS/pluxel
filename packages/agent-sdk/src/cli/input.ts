import { open } from 'node:fs/promises'
import { constants } from 'node:fs'

const MAX_JSON_BYTES = 1024 * 1024

export class CliInputError extends Error {
	override readonly name = 'CliInputError'
	constructor(
		readonly code: 'invalid_input' | 'input_too_large',
		message: string,
	) {
		super(message)
	}
}

export async function readBoundedFile(
	file: string,
	limit: number = MAX_JSON_BYTES,
): Promise<Buffer> {
	await using handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
	const stat = await handle.stat()
	if (!stat.isFile()) throw new CliInputError('invalid_input', 'Expected a regular file')
	const buffer = Buffer.alloc(limit + 1)
	let size = 0
	while (size < buffer.length) {
		const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null)
		if (!bytesRead) break
		size += bytesRead
	}
	if (size > limit) throw new CliInputError('input_too_large', `File exceeds ${limit} bytes`)
	return buffer.subarray(0, size)
}

export function parseInput(source: string): unknown {
	if (Buffer.byteLength(source) > MAX_JSON_BYTES)
		throw new CliInputError('input_too_large', 'JSON input exceeds 1 MiB')
	let value: unknown
	try {
		value = JSON.parse(source)
	} catch {
		throw new CliInputError('invalid_input', 'Input must be valid JSON')
	}
	const visit = (item: unknown, depth: number) => {
		if (depth > 64) throw new CliInputError('invalid_input', 'JSON input exceeds 64 nesting levels')
		if (typeof item === 'number' && !Number.isFinite(item))
			throw new CliInputError('invalid_input', 'JSON numbers must be finite')
		if (Array.isArray(item)) for (const child of item) visit(child, depth + 1)
		else if (item !== null && typeof item === 'object')
			for (const child of Object.values(item)) visit(child, depth + 1)
	}
	visit(value, 0)
	return value
}
