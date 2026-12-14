import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { normalizePath, type Plugin } from 'vite'
import { HOST_VITE_ENVIRONMENT } from './environment'

type RecordedFileBytes = Readonly<{
	hash: string
	mtimeNs: bigint
	ctimeNs: bigint
	size: bigint
	ino: bigint
}>

// Only trust the stat fast-path when the file has not been modified in the last 50ms,
// preventing false hits from same-tick in-place overwrites on coarse-resolution filesystems.
const STAT_GUARD_WINDOW_NS = 50_000_000n
const CHANGED_CONCURRENCY = 16

function isErrorCode(error: unknown, code: string): boolean {
	return Boolean(error && typeof error === 'object' && 'code' in error && error.code === code)
}

function statMatchesRecorded(
	info: BigIntStats,
	recorded: RecordedFileBytes,
	nowNs: bigint,
): boolean {
	return (
		info.isFile() &&
		info.size === recorded.size &&
		info.ino === recorded.ino &&
		info.mtimeNs === recorded.mtimeNs &&
		info.ctimeNs === recorded.ctimeNs &&
		nowNs - info.mtimeNs > STAT_GUARD_WINDOW_NS
	)
}

/** Remember bytes at Vite load, so republishing a wrapper never evicts unchanged shared modules. */
export function createHostModuleBytes(): {
	plugin: Plugin
	snapshot(files: Iterable<string>): ReadonlyMap<string, string>
	unchanged(file: string, snapshot?: ReadonlyMap<string, string>): Promise<boolean>
	changed(files: Iterable<string>): Promise<string[]>
} {
	const loaded = new Map<string, RecordedFileBytes>()
	const snapshotRecords = new WeakMap<
		ReadonlyMap<string, string>,
		ReadonlyMap<string, RecordedFileBytes>
	>()
	const digest = async (file: string) =>
		createHash('sha256')
			.update(await readFile(file))
			.digest('hex')
	const matchesRecorded = async (file: string, recorded: RecordedFileBytes): Promise<boolean> => {
		let info: BigIntStats
		try {
			info = await stat(file, { bigint: true })
		} catch (error) {
			if (isErrorCode(error, 'ENOENT')) return false
			throw error
		}
		if (statMatchesRecorded(info, recorded, BigInt(Date.now()) * 1_000_000n)) {
			return true
		}
		try {
			return (await digest(file)) === recorded.hash
		} catch (error) {
			if (isErrorCode(error, 'ENOENT')) return false
			throw error
		}
	}
	const plugin: Plugin = {
		name: 'pluxel:host-module-bytes',
		enforce: 'pre',
		applyToEnvironment: (environment) => environment.name === HOST_VITE_ENVIRONMENT,
		async load(id) {
			const file = id.split(/[?#]/)[0]!
			if (isAbsolute(file)) {
				const path = normalizePath(file)
				try {
					const info = await stat(file, { bigint: true })
					const existing = loaded.get(path)
					if (existing && statMatchesRecorded(info, existing, BigInt(Date.now()) * 1_000_000n)) {
						return null
					}
					const data = await readFile(file)
					const hash = createHash('sha256').update(data).digest('hex')
					loaded.set(path, {
						hash,
						mtimeNs: info.size === BigInt(data.byteLength) ? info.mtimeNs : -1n,
						ctimeNs: info.ctimeNs,
						size: info.size,
						ino: info.ino,
					})
				} catch (error) {
					if (
						!error ||
						typeof error !== 'object' ||
						!('code' in error) ||
						!['ENOENT', 'EISDIR'].includes(String(error.code))
					)
						throw error
				}
			}
			return null
		},
	}
	return {
		plugin,
		/** Capture a successfully evaluated candidate before another load can replace its facts. */
		snapshot(files: Iterable<string>): ReadonlyMap<string, string> {
			const hashes = new Map<string, string>()
			const records = new Map<string, RecordedFileBytes>()
			for (const file of files) {
				const path = normalizePath(file)
				const value = loaded.get(path)
				if (!value) continue
				hashes.set(path, value.hash)
				records.set(path, value)
			}
			snapshotRecords.set(hashes, records)
			return hashes
		},
		/** A late dependency notification cannot evict bytes already loaded through another entry. */
		async unchanged(file: string, snapshot?: ReadonlyMap<string, string>): Promise<boolean> {
			const path = normalizePath(file)
			if (snapshot === undefined) {
				const recorded = loaded.get(path)
				if (!recorded) return false
				return matchesRecorded(file, recorded)
			}
			const previous = snapshot.get(path)
			if (!previous) return false
			const recorded = snapshotRecords.get(snapshot)?.get(path)
			if (recorded && recorded.hash === previous) {
				return matchesRecorded(file, recorded)
			}
			try {
				return (await digest(file)) === previous
			} catch (error) {
				if (isErrorCode(error, 'ENOENT')) return false
				throw error
			}
		},
		async changed(files: Iterable<string>): Promise<string[]> {
			const candidates: Array<{ file: string; recorded: RecordedFileBytes }> = []
			for (const file of files) {
				const recorded = loaded.get(normalizePath(file))
				if (recorded) candidates.push({ file, recorded })
			}
			if (candidates.length === 0) return []
			const flags = Array.from({ length: candidates.length }, () => false)
			const concurrency = Math.min(CHANGED_CONCURRENCY, candidates.length)
			let nextIndex = 0
			await Promise.all(
				Array.from({ length: concurrency }, async () => {
					for (;;) {
						const index = nextIndex++
						if (index >= candidates.length) return
						const { file, recorded } = candidates[index]!
						flags[index] = !(await matchesRecorded(file, recorded))
					}
				}),
			)
			const changed: string[] = []
			for (let index = 0; index < candidates.length; index++) {
				if (flags[index]) changed.push(candidates[index]!.file)
			}
			return changed
		},
	}
}
