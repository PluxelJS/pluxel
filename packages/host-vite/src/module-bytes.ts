import { hash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { isRunnableDevEnvironment, normalizePath, type Plugin, type ViteDevServer } from 'vite'
import { getHostModuleRunner, HOST_VITE_ENVIRONMENT } from './environment'

const READ_CONCURRENCY = 16

async function digest(file: string): Promise<string> {
	return hash('sha256', await readFile(file))
}

/** Remember disk bytes without replacing Vite's loader or any user-defined load hook. */
export function createHostModuleBytes() {
	const loaded = new Map<string, string>()
	const evaluated = new WeakMap<object, string>()
	const plugin: Plugin = {
		name: 'pluxel:host-module-bytes',
		enforce: 'pre',
		applyToEnvironment: (environment) => environment.name === HOST_VITE_ENVIRONMENT,
		async load(id) {
			const file = id.split(/[?#]/, 1)[0]!
			if (!isAbsolute(file)) return null
			// A transform can race the first candidate snapshot. Preserve the bytes
			// belonging to the existing namespace before replacing this ID's load.
			const previous = loaded.get(id)
			if (previous && isRunnableDevEnvironment(this.environment)) {
				const meta = this.environment.runner.evaluatedModules.getModuleById(id)?.meta
				if (meta && !evaluated.has(meta)) evaluated.set(meta, previous)
			}
			try {
				loaded.set(id, await digest(file))
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code
				if (code !== 'ENOENT' && code !== 'EISDIR') throw error
				loaded.delete(id)
			}
			return null
		},
	}

	// A same-size overwrite can preserve both timestamps on a coarse filesystem.
	// Only the bytes can prove a late notification belongs to an already loaded revision.
	async function unchanged(file: string, snapshot: ReadonlyMap<string, string> = loaded) {
		const previous = snapshot.get(normalizePath(file))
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
		forget(server: ViteDevServer, file: string): void {
			const graph = server.environments[HOST_VITE_ENVIRONMENT].moduleGraph
			for (const { id } of graph.getModulesByFile(file) ?? []) if (id) loaded.delete(id)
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
		): Promise<string[]> {
			const candidates = Array.from(files).filter(
				(file) => snapshot !== undefined || loaded.has(normalizePath(file)),
			)
			const changed: string[] = []
			for (let i = 0; i < candidates.length; i += READ_CONCURRENCY) {
				const batch = candidates.slice(i, i + READ_CONCURRENCY)
				const matches = await Promise.all(batch.map((file) => unchanged(file, snapshot)))
				for (const [index, file] of batch.entries()) {
					if (!matches[index]) changed.push(file)
				}
			}
			return changed
		},
	}
}
