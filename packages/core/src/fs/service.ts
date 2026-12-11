import type { RootContext } from '../context/Context'
import {
	MAX_DOCUMENT_BYTES,
	type CoreDocumentStorage,
	type HostDocumentProvider,
	type HostPersistenceRetention,
} from '../storage/documents'
import { InMemory, PassthroughFS, type BoundContext, type FileSystem } from '@zenfs/core'
import { withErrno } from 'kerium'
import { dirname, join, resolve } from 'pathe'
import { syncFsDirectory } from './atomic'
import { FsDocuments } from './documents'
import { FsMounts, type ResolvedZenFsConfig } from './config'

export { snapshotZenFsConfig } from './config'
export type { ZenFsConfig } from './config'
export type FsPromises = BoundContext['fs']['promises'] & {
	/** @internal Force data or directory metadata through a backend's native sync boundary. */
	syncPath?(path: string, directory: boolean): Promise<void>
}

export interface FsRequirement {
	durable?: boolean
	writable?: boolean
	/** Bind the directory without creating it. Writes can still create files under it. */
	create?: boolean
	/** Require a directory tree that can be replaced by a single filesystem. */
	singleMount?: boolean
}

function validateDirectory(path: string): void {
	if (
		typeof path !== 'string' ||
		path.length === 0 ||
		path.includes('\\') ||
		path.includes('\0') ||
		/^[A-Za-z]:/.test(path) ||
		path.split('/').some((part) => part === '' || part === '.' || part === '..')
	)
		throw new TypeError(`[core.fs] expected a canonical relative directory: ${path}`)
}

/** One Host owns preparation, bound directories and final backend closure. */
export class FsService implements HostDocumentProvider {
	private readyPromise?: Promise<BoundContext>
	private mounts?: FsMounts
	private readonly directories = new Map<string, Promise<BoundContext>>()
	private readonly createdDirectories = new Map<string, Promise<void>>()
	private readonly documentDirectories = new Map<string, FsDocuments>()
	private closed = false
	private disposal?: Promise<void>

	constructor(
		private readonly root: RootContext,
		private readonly config: ResolvedZenFsConfig,
	) {
		root.effects.defer(() => this.dispose(), { tag: 'Fs', phase: 'final' })
	}

	async ready(requirement?: FsRequirement): Promise<void> {
		this.assertOpen(requirement)
		this.readyPromise ??= this.openMounts()
		await this.readyPromise
		this.assertOpen(requirement)
		this.assertRequirements('/', requirement)
	}

	/** Borrow a fixed directory. Writable directories are created lazily; readonly reads never create. */
	async directory(path: string, requirement?: FsRequirement): Promise<FsPromises> {
		validateDirectory(path)
		this.assertOpen(requirement)
		await this.ready()
		this.assertRequirements(`/${path}`, requirement)
		let directory = this.directories.get(path)
		if (!directory) {
			directory = this.bindDirectory(path)
			this.directories.set(path, directory)
		}
		const context = await directory
		if (requirement?.create !== false) {
			let created = this.createdDirectories.get(path)
			if (!created) {
				created = this.ensureDirectory(path)
				this.createdDirectories.set(path, created)
			}
			await created
		}
		this.assertOpen(requirement)
		return context.fs.promises
	}

	/** Pure, borrowed Host document adapter; its first async operation prepares the same backend. */
	open(path: string, maxBytes: number = MAX_DOCUMENT_BYTES): CoreDocumentStorage {
		validateDirectory(path)
		this.assertOpen()
		if (this.disposal) throw withErrno('EBADF', 'Host filesystem is closed')
		if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)
			throw new TypeError('[core.fs] document byte limit must be a positive safe integer')
		let documents = this.documentDirectories.get(path)
		if (!documents) {
			documents = new FsDocuments(
				(requirement) => this.directory(path, requirement),
				maxBytes,
				(error, key) =>
					this.root.logger.error('Cannot observe Host document {path}/{key}', { path, key, error }),
			)
			this.documentDirectories.set(path, documents)
		}
		if (documents.maxBytes !== maxBytes)
			throw new TypeError('[core.fs] a document directory has one fixed byte limit')
		return documents
	}

	/** @internal Retention asserted by the selected mounts; never inferred from backend names. */
	retention(path: string): HostPersistenceRetention {
		validateDirectory(path)
		const absolute = `/${path}`
		const entries = Object.entries(this.config.mounts)
		const parent = entries
			.filter(([point]) => point === '/' || absolute === point || absolute.startsWith(`${point}/`))
			.sort(([a], [b]) => b.length - a.length)[0]!
		const relevant = [
			parent,
			...entries.filter(([point]) => point !== parent[0] && point.startsWith(`${absolute}/`)),
		]
		if (relevant.every(([point]) => this.config.durableMounts.includes(point)))
			return 'declared-durable'
		if (
			relevant.every(
				([, mount]) => mount === InMemory || ('backend' in mount && mount.backend === InMemory),
			)
		)
			return 'session'
		return 'unknown'
	}

	private assertOpen(requirement?: FsRequirement): void {
		if (this.closed) throw withErrno('EBADF', 'Host filesystem is closed')
		if (requirement !== undefined) {
			if (!requirement || typeof requirement !== 'object' || Array.isArray(requirement))
				throw new TypeError('[core.fs] requirement must be an object')
			for (const key of Object.keys(requirement)) {
				if (key !== 'durable' && key !== 'writable' && key !== 'create' && key !== 'singleMount')
					throw new TypeError(`[core.fs] unknown requirement: ${key}`)
			}
		}
		for (const key of ['durable', 'writable', 'create', 'singleMount'] as const) {
			if (requirement?.[key] !== undefined && typeof requirement[key] !== 'boolean')
				throw new TypeError(`[core.fs] requirement.${key} must be a boolean`)
		}
	}

	private async openMounts(): Promise<BoundContext> {
		this.mounts = new FsMounts(this.config)
		return this.mounts.open()
	}

	private relevantMounts(path: string) {
		const mounts = [...this.mounts!.context.mounts]
		const parent = mounts
			.filter(([point]) => point === '/' || path === point || path.startsWith(`${point}/`))
			.sort(([a], [b]) => b.length - a.length)[0]!
		return [
			parent,
			...mounts.filter(
				([point]) => point !== parent[0] && (path === '/' || point.startsWith(`${path}/`)),
			),
		]
	}

	private assertRequirements(path: string, requirement?: FsRequirement): void {
		if (!requirement) return
		const mounts = this.relevantMounts(path)
		if (requirement.singleMount && mounts.length > 1)
			throw withErrno('ENOTSUP', 'Replacing a filesystem directory tree requires a single mount')
		for (const [point, fs] of mounts) {
			if (requirement.durable && !this.config.durableMounts.includes(point))
				throw withErrno(
					'ENOTSUP',
					`Durable storage is required; mount ${point} has no persistence declaration`,
				)
			if (requirement.writable && (fs.attributes.has('readonly') || fs.attributes.has('no_write')))
				throw withErrno('EROFS', `Writable storage is required; mount ${point} is readonly`)
		}
	}

	private async bindDirectory(path: string): Promise<BoundContext> {
		const root = await this.readyPromise!
		this.assertOpen()
		const bound = root.bind({ root: `/${path}`, pwd: '/' })
		this.installNativeSync(bound, `/${path}`)
		return bound
	}

	private async ensureDirectory(path: string): Promise<void> {
		const root = await this.readyPromise!
		const [[, fs]] = this.relevantMounts(`/${path}`)
		if (fs.attributes.has('readonly') || fs.attributes.has('no_write')) return
		const first = await root.fs.promises.mkdir(path, { recursive: true })
		if (!first) return
		const promises = this.installNativeSync(root, '/')
		for (let dir = dirname(`/${path}`); ; dir = dirname(dir)) {
			await syncFsDirectory(promises, dir)
			if (dir === dirname(first) || dir === '/') break
		}
	}

	private installNativeSync(context: BoundContext, base: string): FsPromises {
		const promises: FsPromises = context.fs.promises
		if (promises.syncPath) return promises
		Object.defineProperty(promises, 'syncPath', {
			value: async (path: string, directory: boolean) => {
				const fullPath = join(base, resolve('/', path))
				const [[mount, fs]] = this.relevantMounts(fullPath)
				const native = nativePassthrough(fs)
				if (!native) return
				let relative = fullPath.slice(mount === '/' ? 0 : mount.length) || '/'
				const fold = fs.attributes.get('case_fold')
				if (fold === 'lower') relative = relative.toLowerCase()
				if (fold === 'upper') relative = relative.toUpperCase()
				try {
					const handle = await native.nodeFS.promises.open(native.path(relative), 'r')
					try {
						await handle.sync?.()
					} finally {
						await handle.close()
					}
				} catch (error) {
					const code = error && typeof error === 'object' && 'code' in error && error.code
					if (code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS') return
					if (directory && (code === 'EINVAL' || code === 'EISDIR')) return
					if (
						directory &&
						typeof process !== 'undefined' &&
						process.platform === 'win32' &&
						(code === 'EPERM' || code === 'EACCES')
					)
						return
					throw error
				}
			},
		})
		return promises
	}

	private dispose(): Promise<void> {
		this.disposal ??= (async () => {
			const errors: unknown[] = []
			const documents = await Promise.allSettled(
				[...this.documentDirectories.values()].map((value) => value.close()),
			)
			for (const result of documents) if (result.status === 'rejected') errors.push(result.reason)
			this.closed = true
			await this.readyPromise?.catch((): undefined => undefined)
			// Directory preparation is owned here; arbitrary unawaited caller IO is not.
			await Promise.allSettled(this.directories.values())
			await Promise.allSettled(this.createdDirectories.values())
			try {
				await this.mounts?.dispose()
			} catch (error) {
				errors.push(error)
			}
			this.directories.clear()
			this.createdDirectories.clear()
			this.documentDirectories.clear()
			if (errors.length > 0) throw new AggregateError(errors, 'Failed to close Host filesystem')
		})()
		return this.disposal
	}
}

/** Match native Passthrough views from another installed copy as well. */
function nativePassthrough(fs: FileSystem): PassthroughFS | undefined {
	if (fs instanceof PassthroughFS) return fs
	const native = fs as Partial<PassthroughFS>
	if (
		typeof native.prefix === 'string' &&
		typeof native.path === 'function' &&
		typeof native.nodeFS?.promises?.open === 'function'
	)
		return native as PassthroughFS
	return undefined
}
