import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'

export type WalkFilesOptions = Readonly<{
	excludeDir?: (dirName: string, dirPath: string) => boolean
}>

export function sha256(content: string | Uint8Array): string {
	return createHash('sha256').update(content).digest('hex')
}

export function toPosix(path: string): string {
	return path.replaceAll('\\', '/')
}

export function isPathInside(root: string, target: string): boolean {
	const rel = relative(resolve(root), resolve(target))
	return (
		rel === '' ||
		(rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel))
	)
}

export function isDirectoryPath(target: string): boolean {
	try {
		return statSync(target).isDirectory()
	} catch {
		return false
	}
}

export function isRegularFile(target: string): boolean {
	try {
		return statSync(target).isFile()
	} catch {
		return false
	}
}

export async function walkFiles(root: string, options?: WalkFilesOptions): Promise<string[]> {
	const files: string[] = []
	const excludeDir = options?.excludeDir

	async function visit(dir: string): Promise<void> {
		let entries
		try {
			entries = await readdir(dir, { withFileTypes: true })
		} catch {
			return
		}
		const subdirs: string[] = []
		for (const entry of entries) {
			const fullPath = join(dir, entry.name)
			if (entry.isFile() || entry.isSymbolicLink()) {
				files.push(fullPath)
			} else if (entry.isDirectory()) {
				if (excludeDir?.(entry.name, fullPath)) continue
				subdirs.push(fullPath)
			}
		}
		if (subdirs.length > 0) {
			await Promise.all(subdirs.map((subdir) => visit(subdir)))
		}
	}

	await visit(resolve(root))
	return files
}
