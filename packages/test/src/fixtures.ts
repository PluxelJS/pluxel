import { randomUUID } from 'node:crypto'
import type * as nodeFs from 'node:fs'
import type * as nodeFsPromises from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve, sep } from 'node:path'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
	createFixture as createRawFixture,
	type CreateFixtureOptions,
	type FileTree,
	type FsFixture,
} from 'fs-fixture'
import { create, MemoryProvider, type VirtualFileSystem } from '@platformatic/vfs'

const require = createRequire(import.meta.url)
const realFs = require('node:fs') as typeof nodeFs
const realFsPromises = require('node:fs/promises') as typeof nodeFsPromises
const realOs = require('node:os') as typeof import('node:os')

export type FixturePathLike = string | URL | Buffer
export type FixtureCopyOptions = { recursive?: boolean; force?: boolean }
export type FixtureRmOptions = {
	recursive?: boolean
	force?: boolean
	maxRetries?: number
	retryDelay?: number
}
export type FixtureRmdirOptions = { recursive?: boolean }
const DISK_FIXTURE_CLEANUP_OPTIONS: FixtureRmOptions = {
	recursive: true,
	force: true,
	maxRetries: 5,
	retryDelay: 100,
}
type NamedEntry = string | { name: string }
export type FixtureDirEntry = {
	name: string
	isDirectory?: () => boolean
	isFile?: () => boolean
	isSymbolicLink?: () => boolean
}
export type FixtureStats = {
	isDirectory?: () => boolean
	isFile?: () => boolean
	isSymbolicLink?: () => boolean
	size?: number
	mtimeMs?: number
}

export type FixtureMode = 'memory' | 'disk'

export type FixtureSymlinkType = 'file' | 'dir' | 'junction'

export type FixtureSymlink = Readonly<{
	readonly target: string
	readonly type?: FixtureSymlinkType
}>

export type FixtureFileBuilderApi = Readonly<{
	readonly fixturePath: string
	readonly filePath: string
	getPath(...subpaths: string[]): string
	symlink(targetPath: string, type?: FixtureSymlinkType): FixtureSymlink
}>

export type FixtureFileTree = {
	readonly [path: string]:
		| string
		| Buffer
		| FixtureFileTree
		| ((api: FixtureFileBuilderApi) => string | Buffer | FixtureSymlink | FixtureFileTree)
}

type VirtualFixtureState = {
	root: string
	vfs: VirtualFileSystem
}

export type FixtureFsPromises = {
	access(path: FixturePathLike, mode?: number): Promise<void>
	appendFile(
		path: FixturePathLike,
		data: string | NodeJS.ArrayBufferView,
		options?: BufferEncoding | { encoding?: BufferEncoding; mode?: number },
	): Promise<void>
	copyFile(source: FixturePathLike, destination: FixturePathLike): Promise<void>
	cp(
		source: FixturePathLike,
		destination: FixturePathLike,
		options?: FixtureCopyOptions,
	): Promise<void>
	lstat(path: FixturePathLike, options?: { bigint?: boolean }): Promise<FixtureStats>
	mkdir(path: FixturePathLike, options?: { recursive?: boolean }): Promise<string | undefined>
	mkdtemp(prefix: string): Promise<string>
	readFile: {
		(path: FixturePathLike, options?: { encoding?: null | undefined } | null): Promise<Buffer>
		(path: FixturePathLike, options: BufferEncoding | { encoding: BufferEncoding }): Promise<string>
		(
			path: FixturePathLike,
			options?: BufferEncoding | { encoding?: BufferEncoding | null } | null,
		): Promise<string | Buffer>
	}
	readdir: {
		(path: FixturePathLike, options: { withFileTypes: true }): Promise<FixtureDirEntry[]>
		(path: FixturePathLike, options?: { withFileTypes?: false }): Promise<string[]>
	}
	readlink(path: FixturePathLike, options?: { encoding?: BufferEncoding }): Promise<string>
	realpath(path: FixturePathLike, options?: { encoding?: BufferEncoding }): Promise<string>
	rename(source: FixturePathLike, destination: FixturePathLike): Promise<void>
	rm(path: FixturePathLike, options?: FixtureRmOptions): Promise<void>
	rmdir(path: FixturePathLike, options?: FixtureRmdirOptions): Promise<void>
	stat(path: FixturePathLike, options?: { bigint?: boolean }): Promise<FixtureStats>
	symlink(target: string, path: FixturePathLike, type?: string): Promise<void>
	unlink(path: FixturePathLike): Promise<void>
	writeFile(
		path: FixturePathLike,
		data: string | NodeJS.ArrayBufferView,
		options?: BufferEncoding | { encoding?: BufferEncoding; mode?: number } | null,
	): Promise<void>
}

export type FixtureFs = {
	access(path: FixturePathLike, callback: (error: NodeJS.ErrnoException | null) => void): void
	access(
		path: FixturePathLike,
		mode: number,
		callback: (error: NodeJS.ErrnoException | null) => void,
	): void
	accessSync(path: FixturePathLike, mode?: number): void
	appendFile(
		path: FixturePathLike,
		data: string | NodeJS.ArrayBufferView,
		callback: (error: NodeJS.ErrnoException | null) => void,
	): void
	appendFile(
		path: FixturePathLike,
		data: string | NodeJS.ArrayBufferView,
		options: BufferEncoding | { encoding?: BufferEncoding; mode?: number },
		callback: (error: NodeJS.ErrnoException | null) => void,
	): void
	appendFileSync(
		path: FixturePathLike,
		data: string | NodeJS.ArrayBufferView,
		options?: BufferEncoding | { encoding?: BufferEncoding; mode?: number },
	): void
	copyFile(
		source: FixturePathLike,
		destination: FixturePathLike,
		callback: (error: NodeJS.ErrnoException | null) => void,
	): void
	copyFileSync(source: FixturePathLike, destination: FixturePathLike): void
	cp(
		source: FixturePathLike,
		destination: FixturePathLike,
		callback: (error: NodeJS.ErrnoException | null) => void,
	): void
	cp(
		source: FixturePathLike,
		destination: FixturePathLike,
		options: FixtureCopyOptions,
		callback: (error: NodeJS.ErrnoException | null) => void,
	): void
	cpSync(source: FixturePathLike, destination: FixturePathLike, options?: FixtureCopyOptions): void
	createReadStream(
		path: FixturePathLike,
		options?: Parameters<typeof nodeFs.createReadStream>[1],
	): nodeFs.ReadStream
	createWriteStream(
		path: FixturePathLike,
		options?: Parameters<typeof nodeFs.createWriteStream>[1],
	): nodeFs.WriteStream
	existsSync(path: FixturePathLike): boolean
	lstat(
		path: FixturePathLike,
		callback: (error: NodeJS.ErrnoException | null, stats?: FixtureStats) => void,
	): void
	lstat(
		path: FixturePathLike,
		options: { bigint?: boolean },
		callback: (error: NodeJS.ErrnoException | null, stats?: FixtureStats) => void,
	): void
	lstatSync(
		path: FixturePathLike,
		options?: { bigint?: boolean; throwIfNoEntry?: boolean },
	): FixtureStats | undefined
	mkdir(
		path: FixturePathLike,
		callback: (error: NodeJS.ErrnoException | null, createdPath?: string) => void,
	): void
	mkdir(
		path: FixturePathLike,
		options: { recursive?: boolean },
		callback: (error: NodeJS.ErrnoException | null, createdPath?: string) => void,
	): void
	mkdirSync(path: FixturePathLike, options?: { recursive?: boolean }): string | undefined
	mkdtemp(
		prefix: string,
		callback: (error: NodeJS.ErrnoException | null, directory?: string) => void,
	): void
	mkdtempSync(prefix: string): string
	promises: FixtureFsPromises
	readFile(
		path: FixturePathLike,
		callback: (error: NodeJS.ErrnoException | null, data?: Buffer) => void,
	): void
	readFile(
		path: FixturePathLike,
		options: { encoding?: null | undefined } | null | undefined,
		callback: (error: NodeJS.ErrnoException | null, data?: Buffer) => void,
	): void
	readFile(
		path: FixturePathLike,
		options: BufferEncoding | { encoding: BufferEncoding },
		callback: (error: NodeJS.ErrnoException | null, data?: string) => void,
	): void
	readFile(
		path: FixturePathLike,
		options: BufferEncoding | { encoding?: BufferEncoding | null } | null | undefined,
		callback: (error: NodeJS.ErrnoException | null, data?: string | Buffer) => void,
	): void
	readFileSync: {
		(path: FixturePathLike, options?: { encoding?: null | undefined } | null): Buffer
		(path: FixturePathLike, options: BufferEncoding | { encoding: BufferEncoding }): string
		(
			path: FixturePathLike,
			options?: BufferEncoding | { encoding?: BufferEncoding | null } | null,
		): string | Buffer
	}
	readdir(
		path: FixturePathLike,
		callback: (error: NodeJS.ErrnoException | null, entries?: string[] | FixtureDirEntry[]) => void,
	): void
	readdir(
		path: FixturePathLike,
		options: { withFileTypes?: boolean },
		callback: (error: NodeJS.ErrnoException | null, entries?: string[] | FixtureDirEntry[]) => void,
	): void
	readdirSync(path: FixturePathLike, options: { withFileTypes: true }): FixtureDirEntry[]
	readdirSync(path: FixturePathLike, options?: { withFileTypes?: false }): string[]
	readlink(
		path: FixturePathLike,
		callback: (error: NodeJS.ErrnoException | null, linkString?: string) => void,
	): void
	readlink(
		path: FixturePathLike,
		options: { encoding?: BufferEncoding },
		callback: (error: NodeJS.ErrnoException | null, linkString?: string) => void,
	): void
	readlinkSync(path: FixturePathLike, options?: { encoding?: BufferEncoding }): string
	realpath(
		path: FixturePathLike,
		callback: (error: NodeJS.ErrnoException | null, resolvedPath?: string) => void,
	): void
	realpath(
		path: FixturePathLike,
		options: { encoding?: BufferEncoding },
		callback: (error: NodeJS.ErrnoException | null, resolvedPath?: string) => void,
	): void
	realpathSync(path: FixturePathLike, options?: { encoding?: BufferEncoding }): string
	rename(
		source: FixturePathLike,
		destination: FixturePathLike,
		callback: (error: NodeJS.ErrnoException | null) => void,
	): void
	renameSync(source: FixturePathLike, destination: FixturePathLike): void
	rm(path: FixturePathLike, callback: (error: NodeJS.ErrnoException | null) => void): void
	rm(
		path: FixturePathLike,
		options: FixtureRmOptions,
		callback: (error: NodeJS.ErrnoException | null) => void,
	): void
	rmSync(path: FixturePathLike, options?: FixtureRmOptions): void
	rmdir(path: FixturePathLike, callback: (error: NodeJS.ErrnoException | null) => void): void
	rmdir(
		path: FixturePathLike,
		options: FixtureRmdirOptions,
		callback: (error: NodeJS.ErrnoException | null) => void,
	): void
	rmdirSync(path: FixturePathLike): void
	stat(
		path: FixturePathLike,
		callback: (error: NodeJS.ErrnoException | null, stats?: FixtureStats) => void,
	): void
	stat(
		path: FixturePathLike,
		options: { bigint?: boolean },
		callback: (error: NodeJS.ErrnoException | null, stats?: FixtureStats) => void,
	): void
	statSync(
		path: FixturePathLike,
		options?: { bigint?: boolean; throwIfNoEntry?: boolean },
	): FixtureStats | undefined
	symlink(
		target: string,
		path: FixturePathLike,
		callback: (error: NodeJS.ErrnoException | null) => void,
	): void
	symlink(
		target: string,
		path: FixturePathLike,
		type: string,
		callback: (error: NodeJS.ErrnoException | null) => void,
	): void
	symlinkSync(target: string, path: FixturePathLike, type?: string): void
	unlink(path: FixturePathLike, callback: (error: NodeJS.ErrnoException | null) => void): void
	unlinkSync(path: FixturePathLike): void
	writeFile(
		path: FixturePathLike,
		data: string | NodeJS.ArrayBufferView,
		callback: (error: NodeJS.ErrnoException | null) => void,
	): void
	writeFile(
		path: FixturePathLike,
		data: string | NodeJS.ArrayBufferView,
		options: BufferEncoding | { encoding?: BufferEncoding; mode?: number } | null,
		callback: (error: NodeJS.ErrnoException | null) => void,
	): void
	writeFileSync(
		path: FixturePathLike,
		data: string | NodeJS.ArrayBufferView,
		options?: BufferEncoding | { encoding?: BufferEncoding; mode?: number },
	): void
}

export type FixtureReaddir = typeof nodeFsPromises.readdir & (() => Promise<string[]>)

type FixtureFsApi = {
	mode: FixtureMode
	root: string
	fs: FixtureFs
	fsp: FixtureFsPromises
	tmpdir(): string
}

export interface TestFixture extends AsyncDisposable {
	readonly mode: FixtureMode
	readonly root: string
	readonly path: string
	readonly fs: FixtureFs
	readonly fsp: FixtureFsPromises
	tmpdir(): string
	getPath(...subpaths: string[]): string
	exists(subpath?: string): Promise<boolean>
	rm(subpath?: string): Promise<void>
	cp(sourcePath: string, destinationSubpath?: string, options?: nodeFs.CopyOptions): Promise<void>
	mkdir(folderPath: string): Promise<string | undefined>
	mv(sourcePath: string, destinationPath: string): Promise<void>
	readFile: typeof nodeFsPromises.readFile
	readdir: FixtureReaddir
	writeFile: typeof nodeFsPromises.writeFile
	readJson<T = unknown>(filePath: string): Promise<T>
	writeJson(filePath: string, json: unknown, space?: string | number): Promise<void>
	/** Idempotently removes this fixture's files and directory. Alias for `[Symbol.asyncDispose]()`. */
	close(): Promise<void>
	[Symbol.asyncDispose](): Promise<void>
}

export type MemoryFixtureOptions = Readonly<{
	templateFilter?: nodeFs.CopyOptions['filter']
	fs?: never
	tempDir?: never
}>

export type DiskFixtureOptions = Readonly<{
	tempDir?: string | URL
	templateFilter?: nodeFs.CopyOptions['filter']
	fs?: never
}>

function randomSuffix(): string {
	if (typeof randomUUID === 'function') return randomUUID()
	return `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function createMemoryState(): VirtualFixtureState {
	return {
		root: resolve(realOs.tmpdir(), 'pluxel-vitest-vfs', `${process.pid}-${randomSuffix()}`),
		vfs: create(new MemoryProvider(), { moduleHooks: false }),
	}
}

function toPath(path: FixturePathLike): string {
	if (Buffer.isBuffer(path)) return path.toString()
	return path instanceof URL ? fileURLToPath(path) : path
}

function normalizeData(data: string | NodeJS.ArrayBufferView): string | Buffer {
	if (typeof data === 'string' || Buffer.isBuffer(data)) return data
	return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
}

function entryName(entry: NamedEntry): string {
	return typeof entry === 'string' ? entry : entry.name
}

function isEnoent(error: unknown): boolean {
	return (
		Boolean(error) && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT'
	)
}

function createFsError(
	code: 'ENOENT' | 'ENOTDIR',
	path: string,
	syscall: 'open',
): NodeJS.ErrnoException {
	const action = code === 'ENOENT' ? 'no such file or directory' : 'not a directory'
	return Object.assign(new Error(`${code}: ${action}, ${syscall} '${path}'`), {
		code,
		errno: code === 'ENOENT' ? -2 : -20,
		path,
		syscall,
	}) as NodeJS.ErrnoException
}

function callbackify<T>(
	run: () => Promise<T>,
	callback: (error: NodeJS.ErrnoException | null, value?: T) => void,
) {
	if (typeof callback !== 'function')
		throw new TypeError('A callback is required; use fixture.fsp for Promise operations')
	// Only IO failures reach the error callback; consumer exceptions must not invoke it twice.
	void (async () => {
		let value: T
		try {
			value = await run()
		} catch (error) {
			callback(error as NodeJS.ErrnoException)
			return
		}
		callback(null, value)
	})()
}

function createVirtualRuntime(state: VirtualFixtureState): FixtureFsApi {
	function isVirtualPath(path: FixturePathLike): boolean {
		const abs = resolve(toPath(path))
		return abs === state.root || abs.startsWith(`${state.root}${sep}`)
	}

	function ensureSameWorld(source: FixturePathLike, destination: FixturePathLike) {
		const sourceVirtual = isVirtualPath(source)
		const destinationVirtual = isVirtualPath(destination)
		return { sourceVirtual, destinationVirtual }
	}

	async function ensureVirtualWriteParent(path: string): Promise<void> {
		const parent = dirname(path)
		try {
			const stats = await state.vfs.promises.stat(parent)
			if (!stats.isDirectory()) throw createFsError('ENOTDIR', path, 'open')
		} catch (error) {
			if (isEnoent(error)) throw createFsError('ENOENT', path, 'open')
			throw error
		}
	}

	function ensureVirtualWriteParentSync(path: string): void {
		const parent = dirname(path)
		try {
			const stats = state.vfs.statSync(parent)
			if (!stats.isDirectory()) throw createFsError('ENOTDIR', path, 'open')
		} catch (error) {
			if (isEnoent(error)) throw createFsError('ENOENT', path, 'open')
			throw error
		}
	}

	async function mkdirAny(
		path: string,
		options: { recursive?: boolean } = {},
	): Promise<string | undefined> {
		if (isVirtualPath(path)) return await state.vfs.promises.mkdir(path, options)
		return await realFsPromises.mkdir(path, options)
	}

	function mkdirAnySync(path: string, options: { recursive?: boolean } = {}): string | undefined {
		if (isVirtualPath(path)) return state.vfs.mkdirSync(path, options)
		return realFs.mkdirSync(path, options)
	}

	async function lstatAny(path: string) {
		if (isVirtualPath(path)) return await state.vfs.promises.lstat(path)
		return await realFsPromises.lstat(path)
	}

	function lstatAnySync(path: string) {
		if (isVirtualPath(path)) return state.vfs.lstatSync(path)
		return realFs.lstatSync(path)
	}

	async function readdirAny(path: string, options?: { withFileTypes?: boolean }) {
		if (isVirtualPath(path)) return await state.vfs.promises.readdir(path, options as never)
		return await realFsPromises.readdir(path, options as never)
	}

	function readdirAnySync(path: string, options?: { withFileTypes?: boolean }) {
		if (isVirtualPath(path)) return state.vfs.readdirSync(path, options as never)
		return realFs.readdirSync(path, options as never)
	}

	async function unlinkAny(path: string): Promise<void> {
		if (isVirtualPath(path)) return await state.vfs.promises.unlink(path)
		return await realFsPromises.unlink(path)
	}

	function unlinkAnySync(path: string): void {
		if (isVirtualPath(path)) {
			state.vfs.unlinkSync(path)
			return
		}
		realFs.unlinkSync(path)
	}

	async function rmdirAny(path: string, options: FixtureRmdirOptions = {}): Promise<void> {
		if (options.recursive) {
			await rmAny(path, { recursive: true })
			return
		}
		if (isVirtualPath(path)) return await state.vfs.promises.rmdir(path)
		return await realFsPromises.rmdir(path)
	}

	function rmdirAnySync(path: string): void {
		if (isVirtualPath(path)) {
			state.vfs.rmdirSync(path)
			return
		}
		realFs.rmdirSync(path)
	}

	async function readFileRaw(path: string): Promise<Buffer> {
		if (isVirtualPath(path)) return await state.vfs.promises.readFile(path)
		return await realFsPromises.readFile(path)
	}

	function readFileRawSync(path: string): Buffer {
		if (isVirtualPath(path)) return state.vfs.readFileSync(path)
		return realFs.readFileSync(path)
	}

	async function writeFileRaw(
		path: string,
		data: string | NodeJS.ArrayBufferView,
		options?: BufferEncoding | { encoding?: BufferEncoding; mode?: number } | null,
	): Promise<void> {
		const nextData = normalizeData(data)
		if (isVirtualPath(path)) {
			await ensureVirtualWriteParent(path)
			return await state.vfs.promises.writeFile(path, nextData, options as never)
		}
		return await realFsPromises.writeFile(path, nextData, options as never)
	}

	function writeFileRawSync(
		path: string,
		data: string | NodeJS.ArrayBufferView,
		options?: BufferEncoding | { encoding?: BufferEncoding; mode?: number },
	): void {
		const nextData = normalizeData(data)
		if (isVirtualPath(path)) {
			ensureVirtualWriteParentSync(path)
			state.vfs.writeFileSync(path, nextData, options as never)
			return
		}
		realFs.writeFileSync(path, nextData, options as never)
	}

	async function appendFileRaw(
		path: string,
		data: string | NodeJS.ArrayBufferView,
		options?: BufferEncoding | { encoding?: BufferEncoding; mode?: number },
	): Promise<void> {
		const nextData = normalizeData(data)
		if (isVirtualPath(path)) {
			await ensureVirtualWriteParent(path)
			return await state.vfs.promises.appendFile(path, nextData, options as never)
		}
		return await realFsPromises.appendFile(path, nextData, options as never)
	}

	function appendFileRawSync(
		path: string,
		data: string | NodeJS.ArrayBufferView,
		options?: BufferEncoding | { encoding?: BufferEncoding; mode?: number },
	): void {
		const nextData = normalizeData(data)
		if (isVirtualPath(path)) {
			ensureVirtualWriteParentSync(path)
			state.vfs.appendFileSync(path, nextData, options as never)
			return
		}
		realFs.appendFileSync(path, nextData, options as never)
	}

	async function readlinkAny(path: string): Promise<string> {
		if (isVirtualPath(path)) return await state.vfs.promises.readlink(path)
		return await realFsPromises.readlink(path)
	}

	function readlinkAnySync(path: string): string {
		if (isVirtualPath(path)) return state.vfs.readlinkSync(path)
		return realFs.readlinkSync(path)
	}

	async function copyAny(
		source: string,
		destination: string,
		options: FixtureCopyOptions = {},
	): Promise<void> {
		const sourceStat = await lstatAny(source)
		if (sourceStat.isSymbolicLink()) {
			await mkdirAny(dirname(destination), { recursive: true })
			await symlinkAny(await readlinkAny(source), destination)
			return
		}
		if (sourceStat.isDirectory()) {
			if (!options.recursive)
				throw new Error(`cp() requires recursive=true for directories: ${source}`)
			await mkdirAny(destination, { recursive: true })
			const entries = await readdirAny(source, { withFileTypes: true })
			for (const entry of entries as NamedEntry[]) {
				await copyAny(join(source, entryName(entry)), join(destination, entryName(entry)), options)
			}
			return
		}
		const data = await readFileRaw(source)
		await mkdirAny(dirname(destination), { recursive: true })
		await writeFileRaw(destination, data)
	}

	function copyAnySync(
		source: string,
		destination: string,
		options: FixtureCopyOptions = {},
	): void {
		const sourceStat = lstatAnySync(source)
		if (sourceStat.isSymbolicLink()) {
			mkdirAnySync(dirname(destination), { recursive: true })
			symlinkAnySync(readlinkAnySync(source), destination)
			return
		}
		if (sourceStat.isDirectory()) {
			if (!options.recursive)
				throw new Error(`cp() requires recursive=true for directories: ${source}`)
			mkdirAnySync(destination, { recursive: true })
			const entries = readdirAnySync(source, { withFileTypes: true })
			for (const entry of entries as NamedEntry[]) {
				copyAnySync(join(source, entryName(entry)), join(destination, entryName(entry)), options)
			}
			return
		}
		const data = readFileRawSync(source)
		mkdirAnySync(dirname(destination), { recursive: true })
		writeFileRawSync(destination, data)
	}

	async function rmAny(path: string, options: FixtureRmOptions = {}): Promise<void> {
		try {
			const stats = await lstatAny(path)
			if (stats.isDirectory() && !stats.isSymbolicLink()) {
				if (options.recursive) {
					const entries = await readdirAny(path, { withFileTypes: true })
					for (const entry of entries as NamedEntry[]) {
						await rmAny(join(path, entryName(entry)), options)
					}
				}
				await rmdirAny(path)
				return
			}
			await unlinkAny(path)
		} catch (error) {
			if (options.force && isEnoent(error)) return
			throw error
		}
	}

	function rmAnySync(path: string, options: FixtureRmOptions = {}): void {
		try {
			const stats = lstatAnySync(path)
			if (stats.isDirectory() && !stats.isSymbolicLink()) {
				if (options.recursive) {
					const entries = readdirAnySync(path, { withFileTypes: true })
					for (const entry of entries as NamedEntry[]) {
						rmAnySync(join(path, entryName(entry)), options)
					}
				}
				rmdirAnySync(path)
				return
			}
			unlinkAnySync(path)
		} catch (error) {
			if (options.force && isEnoent(error)) return
			throw error
		}
	}

	async function renameAny(source: string, destination: string): Promise<void> {
		const { sourceVirtual, destinationVirtual } = ensureSameWorld(source, destination)
		if (sourceVirtual === destinationVirtual) {
			await mkdirAny(dirname(destination), { recursive: true })
			if (sourceVirtual) return await state.vfs.promises.rename(source, destination)
			return await realFsPromises.rename(source, destination)
		}
		await copyAny(source, destination, { recursive: true, force: true })
		await rmAny(source, { recursive: true, force: true })
	}

	function renameAnySync(source: string, destination: string): void {
		const { sourceVirtual, destinationVirtual } = ensureSameWorld(source, destination)
		if (sourceVirtual === destinationVirtual) {
			mkdirAnySync(dirname(destination), { recursive: true })
			if (sourceVirtual) {
				state.vfs.renameSync(source, destination)
				return
			}
			realFs.renameSync(source, destination)
			return
		}
		copyAnySync(source, destination, { recursive: true, force: true })
		rmAnySync(source, { recursive: true, force: true })
	}

	async function symlinkAny(target: string, path: string, type?: string): Promise<void> {
		await mkdirAny(dirname(path), { recursive: true })
		if (isVirtualPath(path)) return await state.vfs.promises.symlink(target, path, type)
		return await realFsPromises.symlink(target, path, type as never)
	}

	function symlinkAnySync(target: string, path: string, type?: string): void {
		mkdirAnySync(dirname(path), { recursive: true })
		if (isVirtualPath(path)) {
			state.vfs.symlinkSync(target, path, type)
			return
		}
		realFs.symlinkSync(target, path, type as never)
	}

	function mkdtempPath(prefix: string): string {
		return `${prefix}${randomSuffix()}`
	}

	const fsp: FixtureFsPromises = {
		...realFsPromises,
		access(path: FixturePathLike, mode?: number) {
			if (isVirtualPath(path)) return state.vfs.promises.access(toPath(path), mode)
			return realFsPromises.access(path, mode)
		},
		appendFile(path: FixturePathLike, data, options) {
			return appendFileRaw(toPath(path), data, options)
		},
		copyFile(source: FixturePathLike, destination: FixturePathLike) {
			return copyAny(toPath(source), toPath(destination))
		},
		cp(source: FixturePathLike, destination: FixturePathLike, options?: FixtureCopyOptions) {
			return copyAny(toPath(source), toPath(destination), options)
		},
		lstat: ((path: FixturePathLike, options?: { bigint?: boolean }) => {
			if (isVirtualPath(path)) return state.vfs.promises.lstat(toPath(path), options)
			return realFsPromises.lstat(path, options)
		}) as FixtureFsPromises['lstat'],
		mkdir(path: FixturePathLike, options?: { recursive?: boolean }) {
			return mkdirAny(toPath(path), options)
		},
		async mkdtemp(prefix: string) {
			if (!isVirtualPath(prefix)) return await realFsPromises.mkdtemp(prefix)
			const dir = mkdtempPath(prefix)
			await mkdirAny(dir, { recursive: true })
			return dir
		},
		readFile: ((
			path: FixturePathLike,
			options?: BufferEncoding | { encoding?: BufferEncoding | null } | null,
		) => {
			if (isVirtualPath(path)) return state.vfs.promises.readFile(toPath(path), options as never)
			return realFsPromises.readFile(path, options as never)
		}) as FixtureFsPromises['readFile'],
		readdir: ((path: FixturePathLike, options?: { withFileTypes?: boolean }) => {
			return readdirAny(toPath(path), options)
		}) as FixtureFsPromises['readdir'],
		readlink(path: FixturePathLike, options?: { encoding?: BufferEncoding }) {
			if (isVirtualPath(path)) return state.vfs.promises.readlink(toPath(path), options)
			return realFsPromises.readlink(path, options)
		},
		realpath(path: FixturePathLike, options?: { encoding?: BufferEncoding }) {
			if (isVirtualPath(path)) return state.vfs.promises.realpath(toPath(path), options)
			return realFsPromises.realpath(path, options)
		},
		rename(source: FixturePathLike, destination: FixturePathLike) {
			return renameAny(toPath(source), toPath(destination))
		},
		rm(path: FixturePathLike, options?: FixtureRmOptions) {
			return rmAny(toPath(path), options)
		},
		rmdir(path: FixturePathLike, options?: FixtureRmdirOptions) {
			return rmdirAny(toPath(path), options)
		},
		stat: ((path: FixturePathLike, options?: { bigint?: boolean }) => {
			if (isVirtualPath(path)) return state.vfs.promises.stat(toPath(path), options)
			return realFsPromises.stat(path, options)
		}) as FixtureFsPromises['stat'],
		symlink(target: string, path: FixturePathLike, type?: string) {
			return symlinkAny(target, toPath(path), type)
		},
		unlink(path: FixturePathLike) {
			return unlinkAny(toPath(path))
		},
		writeFile(path: FixturePathLike, data, options) {
			return writeFileRaw(toPath(path), data, options)
		},
	}

	const fs: FixtureFs = {
		...realFs,
		access(
			path: FixturePathLike,
			mode: any,
			callback?: (error: NodeJS.ErrnoException | null) => void,
		) {
			const resolvedCallback = typeof mode === 'function' ? mode : callback
			const resolvedMode = typeof mode === 'function' ? undefined : mode
			if (typeof resolvedCallback !== 'function')
				throw new TypeError('A callback is required; use fixture.fsp for Promise operations')
			callbackify(() => fsp.access(path, resolvedMode), resolvedCallback)
		},
		accessSync(path: FixturePathLike, mode?: number) {
			if (isVirtualPath(path)) return state.vfs.accessSync(toPath(path), mode)
			return realFs.accessSync(path, mode)
		},
		appendFile(
			path: FixturePathLike,
			data,
			options: any,
			callback?: (error: NodeJS.ErrnoException | null) => void,
		) {
			const resolvedCallback = typeof options === 'function' ? options : callback
			const resolvedOptions = typeof options === 'function' ? undefined : options
			if (typeof resolvedCallback !== 'function')
				throw new TypeError('A callback is required; use fixture.fsp for Promise operations')
			callbackify(
				() => fsp.appendFile(path, normalizeData(data), resolvedOptions),
				resolvedCallback,
			)
		},
		appendFileSync(path: FixturePathLike, data, options?) {
			return appendFileRawSync(toPath(path), data, options)
		},
		copyFile(source: FixturePathLike, destination: FixturePathLike, callback) {
			callbackify(() => fsp.copyFile(source, destination), callback)
		},
		cp(
			source: FixturePathLike,
			destination: FixturePathLike,
			options: any,
			callback?: (error: NodeJS.ErrnoException | null) => void,
		) {
			const resolvedCallback = typeof options === 'function' ? options : callback
			const resolvedOptions = typeof options === 'function' ? undefined : options
			if (typeof resolvedCallback !== 'function')
				throw new TypeError('A callback is required; use fixture.fsp for Promise operations')
			callbackify(() => fsp.cp(source, destination, resolvedOptions), resolvedCallback)
		},
		cpSync(source: FixturePathLike, destination: FixturePathLike, options?: FixtureCopyOptions) {
			return copyAnySync(toPath(source), toPath(destination), options)
		},
		copyFileSync(source: FixturePathLike, destination: FixturePathLike) {
			return copyAnySync(toPath(source), toPath(destination))
		},
		createReadStream(
			path: FixturePathLike,
			options?: Parameters<typeof nodeFs.createReadStream>[1],
		) {
			if (isVirtualPath(path)) {
				return state.vfs.createReadStream(toPath(path), options as never) as nodeFs.ReadStream
			}
			return realFs.createReadStream(path, options)
		},
		createWriteStream(
			path: FixturePathLike,
			options?: Parameters<typeof nodeFs.createWriteStream>[1],
		) {
			if (!isVirtualPath(path)) return realFs.createWriteStream(path, options)
			const targetPath = toPath(path)
			const chunks: Buffer[] = []
			const streamOptions = typeof options === 'object' && options !== null ? options : {}
			const flags = streamOptions.flags ?? 'w'
			const encoding = streamOptions.encoding ?? 'utf8'
			return new Writable({
				write(chunk, chunkEncoding, callback) {
					const nextEncoding: BufferEncoding = Buffer.isBuffer(chunk)
						? (encoding as BufferEncoding)
						: chunkEncoding
					chunks.push(
						Buffer.isBuffer(chunk)
							? chunk
							: Buffer.from(chunk as string, nextEncoding as BufferEncoding),
					)
					callback()
				},
				final(callback) {
					const data = Buffer.concat(chunks)
					void (async () => {
						try {
							await (flags.includes('a')
								? appendFileRaw(targetPath, data, { encoding })
								: writeFileRaw(targetPath, data, { encoding }))
							callback()
						} catch (error) {
							callback(error as NodeJS.ErrnoException)
						}
					})()
				},
			}) as nodeFs.WriteStream
		},
		existsSync(path: FixturePathLike) {
			if (isVirtualPath(path)) return state.vfs.existsSync(toPath(path))
			return realFs.existsSync(path)
		},
		lstat(
			path: FixturePathLike,
			options: any,
			callback?: (error: NodeJS.ErrnoException | null, stats?: FixtureStats) => void,
		) {
			const resolvedCallback = typeof options === 'function' ? options : callback
			const resolvedOptions = typeof options === 'function' ? undefined : options
			if (typeof resolvedCallback !== 'function')
				throw new TypeError('A callback is required; use fixture.fsp for Promise operations')
			callbackify(() => fsp.lstat(path, resolvedOptions), resolvedCallback as never)
		},
		lstatSync(path: FixturePathLike, options?: { bigint?: boolean; throwIfNoEntry?: boolean }) {
			try {
				if (isVirtualPath(path)) return state.vfs.lstatSync(toPath(path), options)
				return realFs.lstatSync(path, options as never)
			} catch (error) {
				if (options?.throwIfNoEntry === false && isEnoent(error)) return undefined
				throw error
			}
		},
		mkdir(
			path: FixturePathLike,
			options: any,
			callback?: (error: NodeJS.ErrnoException | null, createdPath?: string) => void,
		) {
			const resolvedCallback = typeof options === 'function' ? options : callback
			const resolvedOptions = typeof options === 'function' ? undefined : options
			if (typeof resolvedCallback !== 'function')
				throw new TypeError('A callback is required; use fixture.fsp for Promise operations')
			callbackify(() => fsp.mkdir(path, resolvedOptions), resolvedCallback as never)
		},
		mkdirSync(path: FixturePathLike, options?: { recursive?: boolean }) {
			return mkdirAnySync(toPath(path), options)
		},
		mkdtemp(prefix: string, callback) {
			callbackify(() => fsp.mkdtemp(prefix), callback as never)
		},
		mkdtempSync(prefix: string) {
			if (!isVirtualPath(prefix)) return realFs.mkdtempSync(prefix)
			const dir = mkdtempPath(prefix)
			mkdirAnySync(dir, { recursive: true })
			return dir
		},
		promises: fsp,
		readFile: ((
			path: FixturePathLike,
			options: any,
			callback?: (error: NodeJS.ErrnoException | null, data?: string | Buffer) => void,
		) => {
			const resolvedCallback = typeof options === 'function' ? options : callback
			const resolvedOptions = typeof options === 'function' ? undefined : options
			if (typeof resolvedCallback !== 'function')
				throw new TypeError('A callback is required; use fixture.fsp for Promise operations')
			callbackify(() => fsp.readFile(path, resolvedOptions as never), resolvedCallback as never)
		}) as FixtureFs['readFile'],
		readFileSync: ((
			path: FixturePathLike,
			options?: BufferEncoding | { encoding?: BufferEncoding | null } | null,
		) => {
			if (isVirtualPath(path)) return state.vfs.readFileSync(toPath(path), options as never)
			return realFs.readFileSync(path, options as never)
		}) as FixtureFs['readFileSync'],
		readdir(
			path: FixturePathLike,
			options: any,
			callback?: (
				error: NodeJS.ErrnoException | null,
				entries?: string[] | FixtureDirEntry[],
			) => void,
		) {
			const resolvedCallback = typeof options === 'function' ? options : callback
			const resolvedOptions = typeof options === 'function' ? undefined : options
			if (typeof resolvedCallback !== 'function')
				throw new TypeError('A callback is required; use fixture.fsp for Promise operations')
			callbackify(() => fsp.readdir(path, resolvedOptions), resolvedCallback as never)
		},
		readdirSync: ((path: FixturePathLike, options?: { withFileTypes?: boolean }) => {
			return readdirAnySync(toPath(path), options)
		}) as FixtureFs['readdirSync'],
		readlink(
			path: FixturePathLike,
			options: any,
			callback?: (error: NodeJS.ErrnoException | null, linkString?: string) => void,
		) {
			const resolvedCallback = typeof options === 'function' ? options : callback
			const resolvedOptions = typeof options === 'function' ? undefined : options
			if (typeof resolvedCallback !== 'function')
				throw new TypeError('A callback is required; use fixture.fsp for Promise operations')
			callbackify(() => fsp.readlink(path, resolvedOptions), resolvedCallback as never)
		},
		readlinkSync(path: FixturePathLike, options?: { encoding?: BufferEncoding }) {
			if (isVirtualPath(path)) return state.vfs.readlinkSync(toPath(path), options)
			return realFs.readlinkSync(path, options)
		},
		realpath(
			path: FixturePathLike,
			options: any,
			callback?: (error: NodeJS.ErrnoException | null, resolvedPath?: string) => void,
		) {
			const resolvedCallback = typeof options === 'function' ? options : callback
			const resolvedOptions = typeof options === 'function' ? undefined : options
			if (typeof resolvedCallback !== 'function')
				throw new TypeError('A callback is required; use fixture.fsp for Promise operations')
			callbackify(() => fsp.realpath(path, resolvedOptions), resolvedCallback as never)
		},
		realpathSync(path: FixturePathLike, options?: { encoding?: BufferEncoding }) {
			if (isVirtualPath(path)) return state.vfs.realpathSync(toPath(path), options)
			return realFs.realpathSync(path, options)
		},
		rename(source: FixturePathLike, destination: FixturePathLike, callback) {
			callbackify(() => fsp.rename(source, destination), callback)
		},
		renameSync(source: FixturePathLike, destination: FixturePathLike) {
			return renameAnySync(toPath(source), toPath(destination))
		},
		rm(
			path: FixturePathLike,
			options: any,
			callback?: (error: NodeJS.ErrnoException | null) => void,
		) {
			const resolvedCallback = typeof options === 'function' ? options : callback
			const resolvedOptions = typeof options === 'function' ? undefined : options
			if (typeof resolvedCallback !== 'function')
				throw new TypeError('A callback is required; use fixture.fsp for Promise operations')
			callbackify(() => fsp.rm(path, resolvedOptions), resolvedCallback)
		},
		rmSync(path: FixturePathLike, options?: FixtureRmOptions) {
			return rmAnySync(toPath(path), options)
		},
		rmdir(
			path: FixturePathLike,
			options: any,
			callback?: (error: NodeJS.ErrnoException | null) => void,
		) {
			const resolvedCallback = typeof options === 'function' ? options : callback
			const resolvedOptions = typeof options === 'function' ? undefined : options
			if (typeof resolvedCallback !== 'function')
				throw new TypeError('A callback is required; use fixture.fsp for Promise operations')
			callbackify(() => fsp.rmdir(path, resolvedOptions), resolvedCallback)
		},
		rmdirSync(path: FixturePathLike) {
			return rmdirAnySync(toPath(path))
		},
		stat(
			path: FixturePathLike,
			options: any,
			callback?: (error: NodeJS.ErrnoException | null, stats?: unknown) => void,
		) {
			const resolvedCallback = typeof options === 'function' ? options : callback
			const resolvedOptions = typeof options === 'function' ? undefined : options
			if (typeof resolvedCallback !== 'function')
				throw new TypeError('A callback is required; use fixture.fsp for Promise operations')
			callbackify(() => fsp.stat(path, resolvedOptions), resolvedCallback as never)
		},
		statSync(path: FixturePathLike, options?: { bigint?: boolean; throwIfNoEntry?: boolean }) {
			try {
				if (isVirtualPath(path)) return state.vfs.statSync(toPath(path), options)
				return realFs.statSync(path, options as never)
			} catch (error) {
				if (options?.throwIfNoEntry === false && isEnoent(error)) return undefined
				throw error
			}
		},
		symlink(
			target: string,
			path: FixturePathLike,
			type: any,
			callback?: (error: NodeJS.ErrnoException | null) => void,
		) {
			const resolvedCallback = typeof type === 'function' ? type : callback
			const resolvedType = typeof type === 'function' ? undefined : type
			if (typeof resolvedCallback !== 'function')
				throw new TypeError('A callback is required; use fixture.fsp for Promise operations')
			callbackify(() => fsp.symlink(target, path, resolvedType), resolvedCallback)
		},
		symlinkSync(target: string, path: FixturePathLike, type?: string) {
			return symlinkAnySync(target, toPath(path), type)
		},
		unlink(path: FixturePathLike, callback) {
			callbackify(() => fsp.unlink(path), callback)
		},
		unlinkSync(path: FixturePathLike) {
			return unlinkAnySync(toPath(path))
		},
		writeFile(
			path: FixturePathLike,
			data,
			options: any,
			callback?: (error: NodeJS.ErrnoException | null) => void,
		) {
			const resolvedCallback = typeof options === 'function' ? options : callback
			const resolvedOptions = typeof options === 'function' ? undefined : options
			if (typeof resolvedCallback !== 'function')
				throw new TypeError('A callback is required; use fixture.fsp for Promise operations')
			callbackify(() => fsp.writeFile(path, data, resolvedOptions), resolvedCallback)
		},
		writeFileSync(path: FixturePathLike, data, options?) {
			return writeFileRawSync(toPath(path), data, options)
		},
	}

	return {
		mode: 'memory',
		root: state.root,
		fs,
		fsp,
		tmpdir: () => state.root,
	}
}

function wrapFixture(raw: FsFixture, runtime: FixtureFsApi): TestFixture {
	let closing: Promise<void> | undefined
	const close = (): Promise<void> =>
		(closing ??= runtime.fsp.rm(
			raw.path,
			runtime.mode === 'disk' ? DISK_FIXTURE_CLEANUP_OPTIONS : { recursive: true, force: true },
		))
	// Keep fs-fixture's promise-backed instance intact: its convenience methods close over
	// `raw.fs`, while TestFixture intentionally exposes the Node-style API as `fixture.fs`.
	const fixture = Object.assign(Object.create(raw) as object, runtime, {
		path: raw.path,
		getPath: raw.getPath.bind(raw),
		exists: raw.exists.bind(raw),
		rm: raw.rm.bind(raw),
		cp: raw.cp.bind(raw),
		mkdir: raw.mkdir.bind(raw),
		mv: raw.mv.bind(raw),
		readFile: raw.readFile,
		readdir: raw.readdir,
		writeFile: raw.writeFile,
		readJson: raw.readJson.bind(raw),
		writeJson: raw.writeJson.bind(raw),
		close,
		[Symbol.asyncDispose]: close,
	})
	return fixture as TestFixture
}

export async function createMemoryFixture(
	source?: string | FixtureFileTree,
	options: MemoryFixtureOptions = {},
): Promise<TestFixture> {
	if ('fs' in options || 'tempDir' in options)
		throw new TypeError(
			'Memory fixtures own fs and tempDir; use createDiskFixture for a native temporary directory',
		)
	const state = createMemoryState()
	const runtime = createVirtualRuntime(state)
	const raw = await createRawFixture(source as string | FileTree | undefined, {
		tempDir: state.root,
		fs: runtime.fsp as unknown as CreateFixtureOptions['fs'],
		...(options.templateFilter === undefined
			? {}
			: { templateFilter: options.templateFilter as CreateFixtureOptions['templateFilter'] }),
	})
	return wrapFixture(raw, runtime)
}

export async function createDiskFixture(
	source?: string | FixtureFileTree,
	options: DiskFixtureOptions = {},
): Promise<TestFixture> {
	if ('fs' in options)
		throw new TypeError('Disk fixtures use the native filesystem; fs cannot be overridden')
	const raw = await createRawFixture(source as string | FileTree | undefined, {
		...(options.tempDir === undefined ? {} : { tempDir: options.tempDir }),
		...(options.templateFilter === undefined
			? {}
			: { templateFilter: options.templateFilter as CreateFixtureOptions['templateFilter'] }),
	})
	const root = dirname(raw.path)
	return wrapFixture(raw, {
		mode: 'disk',
		root,
		fs: realFs as unknown as FixtureFs,
		fsp: realFsPromises as unknown as FixtureFsPromises,
		tmpdir: () => root,
	})
}
