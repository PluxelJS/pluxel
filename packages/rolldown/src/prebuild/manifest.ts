import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { PrebuildKey } from '@pluxel/core'
import { assertPrebuildId } from '@pluxel/core/internal'

export const PREBUILD_MANIFEST_VERSION = 1 as const
export const PREBUILD_MANIFEST_DIR = 'prebuild'
export const PREBUILD_MANIFEST_FILE = 'manifest.json'

export interface PackagePrebuildManifestEntry {
	readonly file: string
	readonly sha256: string
}

export interface PackagePrebuildManifest {
	readonly version: typeof PREBUILD_MANIFEST_VERSION
	readonly fragments: Readonly<Record<string, PackagePrebuildManifestEntry>>
}

function sha256Hex(content: string): string {
	return createHash('sha256').update(content, 'utf8').digest('hex')
}

function safeFragmentFilename(id: string): string {
	const slug = id
		.replace(/^@/, '')
		.replaceAll(/[^A-Za-z0-9._-]+/g, '-')
		.replaceAll(/^-+|-+$/g, '')
		.slice(0, 64)
	const hash = sha256Hex(id).slice(0, 8)
	return `${slug || 'fragment'}-${hash}.json`
}

function assertSafeRelativeFile(file: unknown, label: string): asserts file is string {
	if (
		typeof file !== 'string' ||
		!file ||
		file.includes('\0') ||
		file.includes('\\') ||
		isAbsolute(file) ||
		file.split('/').some((part) => !part || part === '.' || part === '..')
	) {
		throw new TypeError(
			`[pluxel:prebuild] Invalid relative fragment path in ${label}: ${String(file)}`,
		)
	}
}

export function parsePackagePrebuildManifest(
	raw: unknown,
	sourcePath: string,
): PackagePrebuildManifest {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new TypeError(`[pluxel:prebuild] Invalid prebuild manifest at ${sourcePath}`)
	}
	const record = raw as Partial<PackagePrebuildManifest>
	if (record.version !== PREBUILD_MANIFEST_VERSION) {
		throw new TypeError(
			`[pluxel:prebuild] Unsupported prebuild manifest version ${String(record.version)} at ${sourcePath}`,
		)
	}
	if (
		!record.fragments ||
		typeof record.fragments !== 'object' ||
		Array.isArray(record.fragments)
	) {
		throw new TypeError(`[pluxel:prebuild] Invalid fragments record in ${sourcePath}`)
	}
	const fragments: Record<string, PackagePrebuildManifestEntry> = Object.create(null)
	for (const [id, entry] of Object.entries(record.fragments)) {
		assertPrebuildId(id, `${sourcePath} fragment key`)
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
			throw new TypeError(`[pluxel:prebuild] Invalid entry for "${id}" in ${sourcePath}`)
		}
		const { file, sha256 } = entry as Partial<PackagePrebuildManifestEntry>
		assertSafeRelativeFile(file, `${sourcePath}#${id}`)
		if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
			throw new TypeError(`[pluxel:prebuild] Invalid sha256 for "${id}" in ${sourcePath}`)
		}
		fragments[id] = Object.freeze({ file, sha256 })
	}
	return Object.freeze({
		version: PREBUILD_MANIFEST_VERSION,
		fragments: Object.freeze(fragments),
	})
}

export function buildPackagePrebuildAssets(serializedById: ReadonlyMap<string, string>): Readonly<{
	manifest: PackagePrebuildManifest
	files: Readonly<Record<string, string>>
}> {
	const files: Record<string, string> = {}
	const fragments: Record<string, PackagePrebuildManifestEntry> = {}
	const sortedIds = [...serializedById.keys()].sort()
	for (const id of sortedIds) {
		assertPrebuildId(id, 'package prebuild key')
		const content = `${serializedById.get(id)!}\n`
		const file = safeFragmentFilename(id)
		const sha256 = sha256Hex(content)
		fragments[id] = Object.freeze({ file, sha256 })
		files[`${PREBUILD_MANIFEST_DIR}/${file}`] = content
	}
	const manifest: PackagePrebuildManifest = Object.freeze({
		version: PREBUILD_MANIFEST_VERSION,
		fragments: Object.freeze(fragments),
	})
	files[`${PREBUILD_MANIFEST_DIR}/${PREBUILD_MANIFEST_FILE}`] =
		`${JSON.stringify(manifest, null, 2)}\n`
	return Object.freeze({
		manifest,
		files: Object.freeze(files),
	})
}

export interface PackagePrebuildFragmentReader {
	readFragment<T>(key: PrebuildKey<T>): Promise<T | undefined>
}

export function createPackagePrebuildFragmentReader(
	packageRoot: string,
	artifactRoot: string,
	onReadFile?: (file: string) => void,
): PackagePrebuildFragmentReader {
	const prebuildDir = resolve(packageRoot, artifactRoot, PREBUILD_MANIFEST_DIR)
	const manifestPath = resolve(prebuildDir, PREBUILD_MANIFEST_FILE)
	let manifestTask: Promise<PackagePrebuildManifest | null> | undefined

	const loadManifest = (): Promise<PackagePrebuildManifest | null> => {
		manifestTask ??= (async () => {
			let text: string
			try {
				text = await readFile(manifestPath, 'utf8')
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
				throw error
			}
			onReadFile?.(manifestPath)
			let parsed: unknown
			try {
				parsed = JSON.parse(text)
			} catch (cause) {
				throw new Error(`[pluxel:prebuild] Failed to parse prebuild manifest ${manifestPath}`, {
					cause,
				})
			}
			return parsePackagePrebuildManifest(parsed, manifestPath)
		})()
		return manifestTask
	}

	return {
		async readFragment<T>(key: PrebuildKey<T>): Promise<T | undefined> {
			const manifest = await loadManifest()
			if (!manifest) return undefined
			const entry = manifest.fragments[key.id]
			if (!entry) return undefined
			const fragmentPath = resolve(prebuildDir, entry.file)
			const rel = relative(prebuildDir, fragmentPath)
			if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
				throw new Error(
					`[pluxel:prebuild] Fragment path "${entry.file}" escapes ${prebuildDir} in ${manifestPath}`,
				)
			}
			const text = await readFile(fragmentPath, 'utf8')
			onReadFile?.(fragmentPath)
			const actual = sha256Hex(text)
			if (actual !== entry.sha256) {
				throw new Error(
					`[pluxel:prebuild] Integrity check failed for fragment "${key.id}" at ${fragmentPath} (expected ${entry.sha256}, got ${actual})`,
				)
			}
			let parsed: unknown
			try {
				parsed = JSON.parse(text)
			} catch (cause) {
				throw new Error(`[pluxel:prebuild] Invalid JSON in fragment ${fragmentPath}`, { cause })
			}
			return key.parse(parsed)
		},
	}
}
