import { open } from 'node:fs/promises'
import { MAX_DOCUMENT_BYTES } from '@pluxel/core/internal'
import { DeploymentDocumentError } from './deployment-document'

/** Read one bounded UTF-8 file, including its BOM when present for source-preserving edits. */
export async function readDeploymentText(file: string): Promise<string> {
	await using handle = await open(file, 'r')
	const { size } = await handle.stat()
	const tooLarge = () => new RangeError(`Document exceeds the ${MAX_DOCUMENT_BYTES}-byte limit`)
	if (size > MAX_DOCUMENT_BYTES) throw tooLarge()
	const stream = handle.createReadStream({ start: 0, end: MAX_DOCUMENT_BYTES, autoClose: false })
	const chunks: Uint8Array[] = []
	let length = 0
	for await (const chunk of stream) {
		const bytes = chunk as Uint8Array
		length += bytes.byteLength
		if (length > MAX_DOCUMENT_BYTES) throw tooLarge()
		chunks.push(bytes)
	}
	try {
		return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
			Buffer.concat(chunks, length),
		)
	} catch (cause) {
		throw new DeploymentDocumentError('yaml', [], undefined, 'Expected a UTF-8 document', cause)
	}
}
