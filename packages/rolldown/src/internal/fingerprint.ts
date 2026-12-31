import { realpathSync, statSync, type Stats } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import type { EffectiveTsconfig } from '../typescript/tsconfig'
import { isDirectoryPath, sha256, toPosix, walkFiles } from './fs-utils'

const AMBIENT_DTS_FILE_RE = /\.d\.[cm]?ts$/i
const LOCKFILE_NAMES = [
	'pnpm-lock.yaml',
	'package-lock.json',
	'yarn.lock',
	'bun.lock',
	'bun.lockb',
] as const

const cachedLockfileHashes = new Map<
	string,
	{ mtimeMs: number; ctimeMs: number; size: number; ino: number; digest: string }
>()

export function isInsideNodeModules(targetPath: string, referenceRoot: string): boolean {
	const targetParts = toPosix(resolve(targetPath)).split('/')
	const refParts = toPosix(resolve(referenceRoot)).split('/')
	let common = 0
	while (
		common < targetParts.length &&
		common < refParts.length &&
		targetParts[common] === refParts[common]
	) {
		common += 1
	}
	return targetParts.slice(common).includes('node_modules')
}

export async function collectLockfileFingerprint(root: string): Promise<Array<[string, string]>> {
	let current = resolve(root)
	for (let depth = 0; depth < 12; depth += 1) {
		const found: Array<{ file: string; info: Stats }> = []
		for (const name of LOCKFILE_NAMES) {
			const file = resolve(current, name)
			try {
				const info = statSync(file)
				if (info.isFile()) found.push({ file, info })
			} catch {
				// Not present at this ancestor level.
			}
		}
		if (found.length > 0) {
			const out: Array<[string, string]> = []
			for (const { file, info } of found) {
				const cached = cachedLockfileHashes.get(file)
				let digest: string
				if (
					cached &&
					cached.mtimeMs === info.mtimeMs &&
					cached.ctimeMs === info.ctimeMs &&
					cached.size === info.size &&
					cached.ino === info.ino
				) {
					digest = cached.digest
				} else {
					const content = await readFile(file)
					digest = sha256(content)
					cachedLockfileHashes.set(file, {
						mtimeMs: info.mtimeMs,
						ctimeMs: info.ctimeMs,
						size: info.size,
						ino: info.ino,
						digest,
					})
				}
				out.push([toPosix(relative(root, file)), digest])
			}
			return out
		}
		const parent = dirname(current)
		if (parent === current) break
		current = parent
	}
	return []
}

export async function collectAmbientTypesFingerprint(
	root: string,
	tsconfig?: EffectiveTsconfig,
): Promise<Array<unknown>> {
	const explicitTypes = Array.isArray(tsconfig?.compilerOptions.types)
		? new Set(
				tsconfig.compilerOptions.types.filter((item): item is string => typeof item === 'string'),
			)
		: undefined
	if (explicitTypes && explicitTypes.size === 0) return []

	const roots: string[] = []
	if (tsconfig?.typeRoots) {
		for (const dir of tsconfig.typeRoots) {
			if (isDirectoryPath(dir)) roots.push(dir)
		}
	} else {
		let current = tsconfig?.configDir ?? resolve(root)
		for (let depth = 0; depth < 12; depth += 1) {
			const candidate = resolve(current, 'node_modules', '@types')
			if (isDirectoryPath(candidate)) roots.push(candidate)
			const parent = dirname(current)
			if (parent === current) break
			current = parent
		}
	}

	const entries: Array<unknown> = []
	for (const typeRoot of roots) {
		const dirents = await readdir(typeRoot, { withFileTypes: true }).catch((): never[] => [])
		const names = dirents
			.filter(
				(entry) =>
					!entry.name.startsWith('.') &&
					(entry.isDirectory() || entry.isSymbolicLink()) &&
					(!explicitTypes || explicitTypes.has(entry.name)),
			)
			.map((entry) => entry.name)
			.sort()
		const inspected = await Promise.all(
			names.map(async (name) => {
				const entryDir = resolve(typeRoot, name)
				let realDir = entryDir
				try {
					realDir = realpathSync(entryDir)
				} catch {
					return [name, 'missing'] as const
				}
				const pkgPath = resolve(realDir, 'package.json')
				const pkgRaw = await readFile(pkgPath).catch((): undefined => undefined)
				if (pkgRaw !== undefined && isInsideNodeModules(realDir, root)) {
					return [name, realDir, sha256(pkgRaw)] as const
				}
				if (!isDirectoryPath(realDir)) return [name, realDir, 'non-dir'] as const
				const crawledFiles = await walkFiles(realDir, {
					excludeDir: (dirName) => dirName === 'node_modules' || dirName === '.git',
				})
				const dtsFiles = crawledFiles
					.map((file) => resolve(file))
					.filter((file) => AMBIENT_DTS_FILE_RE.test(file))
					.sort()
				const digests = await Promise.all(
					dtsFiles.map(async (file) => {
						const content = await readFile(file).catch((): undefined => undefined)
						return [
							toPosix(relative(realDir, file)),
							content ? sha256(content) : 'missing',
						] as const
					}),
				)
				return [name, realDir, pkgRaw ? sha256(pkgRaw) : null, digests] as const
			}),
		)
		entries.push([toPosix(relative(root, typeRoot)), inspected])
	}
	return entries
}
