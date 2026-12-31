import { randomUUID } from 'node:crypto'
import { lstat, open, readFile, rename, rm } from 'node:fs/promises'

/** Commit one reviewed revision without truncating the original on write failure. */
export async function writeCheckedFile(
	file: string,
	original: string,
	next: string,
): Promise<void> {
	const temporary = `${file}.${randomUUID()}.tmp`
	const info = await lstat(file)
	if (!info.isFile())
		throw new Error(`${file} is no longer a regular file. Rerun pluxel lint --fix.`)
	const { mode } = info
	const handle = await open(temporary, 'wx', mode)
	try {
		try {
			await handle.writeFile(next)
			await handle.chmod(mode)
		} finally {
			await handle.close()
		}
		if ((await readFile(file, 'utf8')) !== original)
			throw new Error(`${file} changed during lint. Rerun pluxel lint --fix.`)
		await rename(temporary, file)
	} finally {
		await rm(temporary, { force: true })
	}
}
