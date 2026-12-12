import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'pathe'

export const DEFAULT_ARTIFACT_CACHE_KEEP = 8

const CACHE_FILE_RE = /^[a-f\d]{24}\.json$/
const STALE_TMP_RE = /^[a-f\d]{24}\.json\.tmp-/
const STALE_TMP_AGE_MS = 5 * 60 * 1000

interface ArtifactEnvelope<T> {
	version: number
	key: string
	payload: T
}

export interface JsonArtifactStoreOptions {
	dir: string
	version: number
	keep?: number
}

export interface JsonArtifactStore<T> {
	readonly dir: string
	readonly disabled: boolean
	read(key: string): Promise<T | undefined>
	write(key: string, payload: T): Promise<void>
}

export function isArtifactCacheDisabled(): boolean {
	return process.env.PLUXEL_DISABLE_ARTIFACT_CACHE === '1'
}

/**
 * Shared content-addressed JSON artifact store under `.pluxel/plugin-artifacts/<domain>/`.
 *
 * Guarantees version/key matching, atomic `tmp -> rename` writes, FIFO write-order pruning,
 * and silent fallback to cache miss on missing or corrupted entries.
 */
export function createJsonArtifactStore<T>(
	options: JsonArtifactStoreOptions,
): JsonArtifactStore<T> {
	const { dir, version, keep = DEFAULT_ARTIFACT_CACHE_KEEP } = options

	return {
		dir,
		get disabled(): boolean {
			return isArtifactCacheDisabled()
		},
		async read(key: string): Promise<T | undefined> {
			if (isArtifactCacheDisabled()) return undefined
			const cacheFile = resolve(dir, `${key.slice(0, 24)}.json`)
			let parsed: ArtifactEnvelope<T>
			try {
				parsed = JSON.parse(await readFile(cacheFile, 'utf8')) as ArtifactEnvelope<T>
			} catch {
				return undefined
			}
			if (
				!parsed ||
				typeof parsed !== 'object' ||
				parsed.version !== version ||
				parsed.key !== key ||
				parsed.payload === undefined
			) {
				return undefined
			}
			return parsed.payload
		},
		async write(key: string, payload: T): Promise<void> {
			if (isArtifactCacheDisabled()) return
			const fileName = `${key.slice(0, 24)}.json`
			const cacheFile = resolve(dir, fileName)
			const staged = `${cacheFile}.tmp-${process.pid}-${randomUUID()}`
			try {
				await mkdir(dir, { recursive: true })
				const envelope: ArtifactEnvelope<T> = { version, key, payload }
				await writeFile(staged, `${JSON.stringify(envelope)}\n`, 'utf8')
				await rename(staged, cacheFile)
			} catch {
				await rm(staged, { force: true }).catch((): undefined => undefined)
				return
			}
			const now = Date.now()
			const entries = await readdir(dir).catch((): string[] => [])
			const candidates: Array<{ name: string; mtime: number }> = []
			const staleTemps: string[] = []
			for (const name of entries) {
				if (name === fileName) continue
				if (STALE_TMP_RE.test(name)) {
					const info = await stat(resolve(dir, name)).catch((): null => null)
					if (info?.isFile() && now - info.mtimeMs > STALE_TMP_AGE_MS) staleTemps.push(name)
					continue
				}
				if (!CACHE_FILE_RE.test(name)) continue
				const info = await stat(resolve(dir, name)).catch((): null => null)
				if (info?.isFile()) candidates.push({ name, mtime: info.mtimeMs })
			}
			candidates.sort((a, b) => b.mtime - a.mtime)
			const limit = Math.max(0, keep - 1)
			await Promise.all([
				...candidates
					.slice(limit)
					.map(({ name }) => rm(resolve(dir, name), { force: true }).catch((): void => {})),
				...staleTemps.map((name) => rm(resolve(dir, name), { force: true }).catch((): void => {})),
			])
		},
	}
}
