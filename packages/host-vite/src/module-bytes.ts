import { hash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { isRunnableDevEnvironment, normalizePath, type Plugin, type ViteDevServer } from 'vite'
import { getHostModuleRunner, HOST_VITE_ENVIRONMENT } from './environment'

const READ_CONCURRENCY = 16

async function digest(file: string): Promise<string> {
	return hash('sha256', await readFile(file))
}

export type HostModuleBytes = Readonly<{
	plugin: Plugin
	unchanged(file: string, snapshot?: ReadonlyMap<string, string>): Promise<boolean>
	matchesLoaded(id: string, code: string): boolean
	forget(server: ViteDevServer, file: string): void
	snapshot(server: ViteDevServer, files: Iterable<string>): ReadonlyMap<string, string>
	changed(
		files: Iterable<string>,
		snapshot?: ReadonlyMap<string, string>,
		options?: Readonly<{ onlyLoaded?: boolean }>,
	): Promise<string[]>
}>

/** Remember disk bytes without replacing Vite's loader or any user-defined load hook. */
export function createHostModuleBytes(): HostModuleBytes {
	const loaded = new Map<string, string>()
	const loadedByFile = new Map<string, Set<string>>()
	const evaluated = new WeakMap<object, string>()

	function recordLoaded(file: string, id: string, value: string): void {
		loaded.set(id, value)
		let ids = loadedByFile.get(file)
		if (!ids) {
			ids = new Set()
			loadedByFile.set(file, ids)
		}
		ids.add(id)
	}

	function deleteLoaded(file: string, id: string): void {
		loaded.delete(id)
		const ids = loadedByFile.get(file)
		if (!ids) return
		ids.delete(id)
		if (ids.size === 0) loadedByFile.delete(file)
	}

	function loadedState(file: string): { present: boolean; digest: string | undefined } {
		const ids = loadedByFile.get(file)
		if (!ids || ids.size === 0) return { present: false, digest: undefined }
		let value: string | undefined
		for (const id of ids) {
			const bytes = loaded.get(id)
			if (!bytes || (value && value !== bytes)) return { present: true, digest: undefined }
			value = bytes
		}
		return { present: true, digest: value }
	}

	const plugin: Plugin = {
		name: 'pluxel:host-module-bytes',
		enforce: 'pre',
		applyToEnvironment: (environment) => environment.name === HOST_VITE_ENVIRONMENT,
		async load(id) {
			const rawFile = id.split(/[?#]/, 1)[0]!
			if (!isAbsolute(rawFile)) return null
			const file = normalizePath(rawFile)
			// A transform can race the first candidate snapshot. Preserve the bytes
			// belonging to the existing namespace before replacing this ID's load.
			const previous = loaded.get(id)
			if (previous && isRunnableDevEnvironment(this.environment)) {
				const meta = this.environment.runner.evaluatedModules.getModuleById(id)?.meta
				if (meta && !evaluated.has(meta)) evaluated.set(meta, previous)
			}
			try {
				recordLoaded(file, id, await digest(rawFile))
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code
				if (code !== 'ENOENT' && code !== 'EISDIR') throw error
				deleteLoaded(file, id)
			}
			return null
		},
	}

	// A same-size overwrite can preserve both timestamps on a coarse filesystem.
	// Only the bytes can prove a late notification belongs to an already loaded revision.
	async function unchanged(file: string, snapshot?: ReadonlyMap<string, string>) {
		const normalized = normalizePath(file)
		const previous =
			snapshot !== undefined ? snapshot.get(normalized) : loadedState(normalized).digest
		if (!previous) return false
		try {
			return (await digest(file)) === previous
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
			throw error
		}
	}

	return {
		plugin,
		unchanged,
		/** True when transformed input matches the exact bytes just read in load() for this ID. */
		matchesLoaded(id: string, code: string): boolean {
			const expected = loaded.get(id)
			return expected !== undefined && hash('sha256', code) === expected
		},
		forget(server: ViteDevServer, file: string): void {
			const normalized = normalizePath(file)
			const graph = server.environments[HOST_VITE_ENVIRONMENT].moduleGraph
			for (const { id } of graph.getModulesByFile(file) ?? []) {
				if (id) deleteLoaded(normalized, id)
			}
			const ids = loadedByFile.get(normalized)
			if (ids) {
				for (const id of ids) loaded.delete(id)
				loadedByFile.delete(normalized)
			}
		},
		/** Reused namespaces keep their original bytes even when a later Vite request loaded the file. */
		snapshot(server: ViteDevServer, files: Iterable<string>): ReadonlyMap<string, string> {
			const hashes = new Map<string, string>()
			const graph = getHostModuleRunner(server).evaluatedModules
			for (const file of files) {
				const path = normalizePath(file)
				let value: string | undefined
				for (const { id, meta } of graph.getModulesByFile(path) ?? []) {
					if (!meta || !('code' in meta)) continue
					const bytes = evaluated.get(meta) ?? loaded.get(id)
					// A physical edit covers every query variant. Each evaluated ID must
					// have evidence for the same bytes.
					if (!bytes || (value && value !== bytes)) {
						value = undefined
						break
					}
					evaluated.set(meta, bytes)
					value = bytes
				}
				if (value) hashes.set(path, value)
			}
			return hashes
		},
		/** A snapshot must cover every input to prove a wrapper unchanged. Invalidation only targets loaded files. */
		async changed(
			files: Iterable<string>,
			snapshot?: ReadonlyMap<string, string>,
			options?: Readonly<{ onlyLoaded?: boolean }>,
		): Promise<string[]> {
			const onlyLoaded = options?.onlyLoaded ?? snapshot === undefined
			const candidates = Array.from(files).filter((file) => {
				if (!onlyLoaded) return true
				const normalized = normalizePath(file)
				return snapshot?.has(normalized) || loadedState(normalized).present
			})
			const changed: string[] = []
			for (let i = 0; i < candidates.length; i += READ_CONCURRENCY) {
				const batch = candidates.slice(i, i + READ_CONCURRENCY)
				const matches = await Promise.all(
					batch.map((file) => {
						const normalized = normalizePath(file)
						const baseline = onlyLoaded && !snapshot?.has(normalized) ? undefined : snapshot
						return unchanged(file, baseline)
					}),
				)
				for (const [index, file] of batch.entries()) {
					if (!matches[index]) changed.push(file)
				}
			}
			return changed
		},
	}
}
