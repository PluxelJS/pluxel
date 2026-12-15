import { withErrno } from 'kerium'
import {
	assertDocumentKey,
	encodeDocumentText,
	type CoreDocumentStorage,
} from '../storage/documents'
import { writeFileAtomic } from './atomic'
import { observeFile } from './observe'
import type { FsPromises, FsRequirement } from './service'

// Remote and virtual mounts may preserve timestamps across edits. Recheck bytes even with a stable stamp.
const LARGE_DOCUMENT_BYTES = 64 * 1024
const FULL_OBSERVATION_INTERVAL_MS = 2_000
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
type ObservedRead = { stamp?: string; checkedAt?: number; text?: string; epoch?: number }
type DocumentObserver = { stop(): Promise<void>; confirm(text: string): void }

type Subscription = {
	listener: () => void
	key?: string
	onError?: (error: unknown) => void
}

/** Ordinary UTF-8 files. Domains own their document formats and confirmed state. */
export class FsDocuments implements CoreDocumentStorage {
	private readonly accessed = new Map<string, string | undefined>()
	private readonly listeners = new Set<Subscription>()
	private readonly observers = new Map<string, DocumentObserver>()
	private readonly pending = new Set<Promise<unknown>>()
	private tail: Promise<void> = Promise.resolve()
	private closed = false

	constructor(
		private readonly directory: (requirement?: FsRequirement) => Promise<FsPromises>,
		readonly maxBytes: number,
		private readonly reportError: (error: unknown, key: string) => void,
	) {}

	async requireWritable(): Promise<void> {
		this.assertOpen()
		await this.directory({ writable: true })
	}

	getText(key: string): Promise<string | undefined> {
		this.assertKey(key)
		return this.track(
			this.read(key).then((text) => {
				this.accessed.set(key, text)
				this.observe(key)
				return text
			}),
		)
	}

	put(key: string, text: string): Promise<void> {
		this.assertKey(key)
		const bytes = encodeDocumentText(text, this.maxBytes)
		const task = this.tail.then(async (): Promise<void> => {
			await writeFileAtomic(await this.directory({ writable: true }), key, bytes, { durable: true })
			this.accessed.set(key, text)
			this.observers.get(key)?.confirm(text)
			this.observe(key)
			return undefined
		})
		this.tail = task.catch(() => {})
		return this.track(task)
	}

	stat(key: string): Promise<object | undefined> {
		this.assertKey(key)
		if (!this.accessed.has(key)) this.accessed.set(key, undefined)
		this.observe(key)
		return this.track(
			(async () => {
				const fs = await this.directory()
				try {
					return await fs.stat(key)
				} catch (error) {
					if (missing(error)) return undefined
					throw error
				}
			})(),
		)
	}

	subscribe(listener: () => void, options?: Pick<Subscription, 'key' | 'onError'>): () => void {
		this.assertOpen()
		const key = options?.key
		if (key !== undefined) assertDocumentKey(key)
		const subscription = { listener, key, onError: options?.onError }
		this.listeners.add(subscription)
		if (key !== undefined) this.observe(key)
		else for (const accessed of this.accessed.keys()) this.observe(accessed)
		return () => {
			this.listeners.delete(subscription)
			for (const [observed, observer] of this.observers) {
				if ((key === undefined || key === observed) && !this.hasListener(observed)) {
					this.observers.delete(observed)
					this.track(observer.stop())
				}
			}
		}
	}

	private hasListener(key: string): boolean {
		for (const subscription of this.listeners)
			if (subscription.key === undefined || subscription.key === key) return true
		return false
	}

	async close(): Promise<void> {
		this.closed = true
		this.listeners.clear()
		this.stopObserving()
		const results = await Promise.allSettled(this.pending)
		const errors = results.flatMap((result) =>
			result.status === 'rejected' ? [result.reason] : [],
		)
		if (errors.length > 0) throw new AggregateError(errors, 'Failed to drain filesystem documents')
	}

	private async read(key: string, observed?: ObservedRead): Promise<string | undefined> {
		const epoch = observed?.epoch
		const fs = await this.directory()
		try {
			// Bound reads before allocating the document text as well as after a concurrent replacement.
			const stat = await fs.stat(key)
			if (stat.size > this.maxBytes)
				throw new RangeError(`[core.fs] document exceeds ${this.maxBytes} UTF-8 bytes`)
			// ZenFS can change ctime when a read persists the access timestamp.
			const stamp =
				observed && stat.size >= LARGE_DOCUMENT_BYTES
					? `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeMs}`
					: undefined
			const now = performance.now()
			if (
				observed &&
				stamp !== undefined &&
				observed.stamp === stamp &&
				observed.checkedAt !== undefined &&
				now - observed.checkedAt < FULL_OBSERVATION_INTERVAL_MS
			)
				return observed.text
			const bytes = await fs.readFile(key)
			if (bytes.byteLength > this.maxBytes)
				throw new RangeError(`[core.fs] document exceeds ${this.maxBytes} UTF-8 bytes`)
			let text: string
			try {
				text = decoder.decode(bytes)
			} catch (cause) {
				throw new TypeError(`[core.fs] invalid UTF-8 in ${key}`, { cause })
			}
			if (observed && observed.epoch === epoch) {
				observed.stamp = stamp
				observed.checkedAt = now
				observed.text = text
			}
			return text
		} catch (error) {
			if (observed && observed.epoch === epoch) {
				observed.stamp = undefined
				observed.text = undefined
			}
			if (missing(error)) return undefined
			throw error
		}
	}

	private observe(key: string): void {
		if (this.closed || this.observers.has(key) || !this.hasListener(key)) return
		const observed: ObservedRead = {}
		const stop = observeFile(
			() => this.read(key, observed),
			this.accessed.get(key),
			(text) => {
				this.accessed.set(key, text)
				for (const subscription of this.listeners) {
					if (subscription.key !== undefined && subscription.key !== key) continue
					try {
						subscription.listener()
					} catch (error) {
						this.reportError(error, key)
					}
				}
			},
			(error) => {
				let handled = false
				for (const subscription of this.listeners) {
					if (subscription.key !== key || !subscription.onError) continue
					handled = true
					try {
						subscription.onError(error)
					} catch (listenerError) {
						this.reportError(listenerError, key)
					}
				}
				if (!handled) this.reportError(error, key)
			},
		)
		this.observers.set(key, {
			stop,
			confirm(text) {
				observed.epoch = (observed.epoch ?? 0) + 1
				observed.stamp = undefined
				stop.confirm(text)
			},
		})
	}

	private stopObserving(): void {
		for (const observer of this.observers.values()) this.track(observer.stop())
		this.observers.clear()
	}

	private track<T>(task: Promise<T>): Promise<T> {
		this.pending.add(task)
		void task.then(
			() => this.pending.delete(task),
			() => this.pending.delete(task),
		)
		return task
	}

	private assertKey(key: string): void {
		this.assertOpen()
		assertDocumentKey(key)
	}

	private assertOpen(): void {
		if (this.closed) throw withErrno('EBADF', 'Host documents are closed')
	}
}

function missing(error: unknown): boolean {
	return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
}
