import { watch, type FSWatcher } from 'chokidar'
import { isAbsolute } from 'node:path'
import { normalizePath } from 'vite'
import { hostFileWatchOptions } from './internal/watch-policy'

type DrainableFSWatcher = FSWatcher & {
	lifecycle?: { drain?: () => Promise<void> }
}

/** Own the evaluated dependency closure, ready before publication, in both Vite profiles. */
export function createHostDependencyWatch(options: {
	onChange(file: string, type: 'create' | 'update' | 'delete'): Promise<void>
	onError(error: unknown): void
}) {
	let watcher: DrainableFSWatcher | undefined
	let opening: FSWatcher | undefined
	let currentPolicyKey: string | undefined
	let files = new Set<string>()
	let closed = false
	let closing: Promise<void> | undefined
	let settleReady: (() => void) | undefined
	const pending = new Set<Promise<PromiseSettledResult<void>[]>>()
	return {
		covers(file: string): boolean {
			return files.has(normalizePath(file))
		},
		async replace(input: Iterable<string>): Promise<void> {
			if (closed) return
			// Vite's evaluated closure also includes virtual module IDs, which have no file to watch.
			const next = new Set(
				[...input].filter((file) => isAbsolute(file) && !file.includes('\0')).map(normalizePath),
			)
			if (next.size === files.size && [...next].every((file) => files.has(file))) return
			const policy = next.size > 0 ? hostFileWatchOptions() : undefined
			const policyKey =
				next.size > 0
					? `${/^(?:true|1)$/i.test(process.env.CHOKIDAR_USEPOLLING ?? '')}\0${policy!.pollingInterval}`
					: undefined
			const previous = watcher
			if (next.size === 0) {
				files = next
				watcher = undefined
				currentPolicyKey = undefined
				await previous?.close()
				return
			}
			if (
				previous &&
				policyKey === currentPolicyKey &&
				typeof previous.add === 'function' &&
				typeof previous.unwatch === 'function' &&
				typeof previous.lifecycle?.drain === 'function'
			) {
				const removed: string[] = []
				for (const file of files) {
					if (!next.has(file)) removed.push(file)
				}
				const added: string[] = []
				for (const file of next) {
					if (!files.has(file)) added.push(file)
				}
				files = next
				if (removed.length > 0) previous.unwatch(removed)
				if (added.length > 0) {
					previous.add(added)
					await previous.lifecycle.drain()
				}
				return
			}
			const candidate = watch([...next], {
				...policy,
				ignoreInitial: true,
				followSymlinks: false,
			})
			opening = candidate
			for (const [event, type] of [
				['add', 'create'],
				['change', 'update'],
				['unlink', 'delete'],
			] as const) {
				candidate.on(event, (file) => {
					if (closed || watcher !== candidate || !files.has(normalizePath(file))) return
					const operation = Promise.resolve().then(() =>
						options.onChange(normalizePath(file), type),
					)
					const accepted = Promise.allSettled([operation, operation.catch(options.onError)])
					pending.add(accepted)
					void accepted.then(() => pending.delete(accepted))
				})
			}
			try {
				await new Promise<void>((resolve, reject) => {
					settleReady = resolve
					candidate.once('ready', resolve)
					candidate.once('error', reject)
				})
			} catch (error) {
				// Keep the accepted observer live until its replacement is actually ready.
				const [cleanup] = await Promise.allSettled([candidate.close()])
				if (cleanup.status === 'rejected')
					throw new AggregateError(
						[error, cleanup.reason],
						'[host-vite] dependency watcher startup and cleanup failed',
						{ cause: error },
					)
				throw error
			} finally {
				opening = undefined
				settleReady = undefined
			}
			// close() owns both observers if shutdown interrupted acquisition.
			if (closed) return
			watcher = candidate
			currentPolicyKey = policyKey
			files = next
			candidate.on('error', options.onError)
			await previous?.close()
		},
		close: (): Promise<void> =>
			(closing ??= (async () => {
				closed = true
				files.clear()
				settleReady?.()
				const accepted = [...pending]
				const released = Promise.allSettled([watcher?.close(), opening?.close()])
				// A callback can be awaiting Vite watchChange before entering the driver's lane.
				// Replacement closes only its physical watcher; waiting there would await itself.
				const callbacks = await Promise.all(accepted)
				const results = [...(await released), ...callbacks.flat()]
				const errors = [
					...new Set(
						results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
					),
				]
				if (errors.length > 0)
					throw new AggregateError(errors, '[host-vite] dependency watcher shutdown failed', {
						cause: errors[0],
					})
			})()),
	}
}
