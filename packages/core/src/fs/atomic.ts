import { basename, dirname, join } from 'pathe'
import type { FsPromises } from './service'

/** Commit one complete file by replacing it with a closed, same-directory temporary file. */
export async function writeFileAtomic(
	fs: FsPromises,
	path: string,
	content: string | Uint8Array,
	options?: { durable?: boolean },
): Promise<void> {
	const directory = dirname(path)
	const createdDirectory = await fs.mkdir(directory, { recursive: true })
	const temporary = join(directory, `.tmp.${basename(path)}.${crypto.randomUUID()}`)
	let created = false
	try {
		{
			await using handle = await fs.open(temporary, 'wx', 0o600)
			created = true
			await handle.writeFile(content)
			if (options?.durable) await handle.sync?.()
		}
		if (options?.durable) await fs.syncPath?.(temporary, false)
		await fs.rename(temporary, path)
		created = false
		if (options?.durable) {
			await syncFsDirectory(fs, directory)
			if (createdDirectory) {
				// Persist new directory entries toward the bound root as well.
				for (let dir = dirname(directory); dir !== directory; dir = dirname(dir)) {
					await syncFsDirectory(fs, dir)
					if (dir === '.' || dir === '/') break
				}
			}
		}
	} catch (cause) {
		const errors = [cause]
		if (created) {
			try {
				await fs.unlink(temporary)
			} catch (cleanup) {
				if (
					!(
						cleanup &&
						typeof cleanup === 'object' &&
						'code' in cleanup &&
						cleanup.code === 'ENOENT'
					)
				)
					errors.push(cleanup)
			}
		}
		if (errors.length > 1)
			throw new AggregateError(errors, `Failed to save and remove temporary file: ${path}`, {
				cause,
			})
		throw cause
	}
}

/** Sync a directory entry after a durable rename or unlink if the backend supports it. */
export async function syncFsDirectory(fs: FsPromises, path: string): Promise<void> {
	await fs.syncPath?.(path, true)
}
