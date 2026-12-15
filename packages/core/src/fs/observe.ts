type FileContent = string | Uint8Array | undefined

/** Observe bytes through the selected backend, including writes outside this process.
 * No replication or conflict resolution. Closing waits for the current read/application.
 */
export function observeFile<T extends FileContent>(
	read: () => Promise<T>,
	initial: T,
	onChange: (content: T) => void | Promise<void>,
	onError: (error: unknown) => void,
): (() => Promise<void>) & { confirm(content: T): void } {
	let previous = initial
	let confirmation = 0
	let closed = false
	let reading = false
	let readFailed = false
	let pending: Promise<void> = Promise.resolve()
	const timer = setInterval(() => {
		if (closed || reading) return
		reading = true
		pending = (async () => {
			let content: T
			const recovering = readFailed
			const baseline = confirmation
			try {
				content = await read()
				if (baseline !== confirmation) return
				readFailed = false
			} catch (error) {
				if (baseline !== confirmation) return
				if (!closed && !readFailed) onError(error)
				readFailed = true
				return
			}
			if (closed || (!recovering && sameFileContent(content, previous))) return
			previous = content
			try {
				await onChange(content)
			} catch (error) {
				if (!closed) onError(error)
			}
		})().finally(() => {
			reading = false
		})
	}, 250)
	if (typeof timer === 'object' && 'unref' in timer) timer.unref()
	const stop = async () => {
		closed = true
		clearInterval(timer)
		await pending
	}
	return Object.assign(stop, {
		confirm(content: T) {
			confirmation++
			readFailed = false
			previous = content
		},
	})
}

function sameFileContent(a: FileContent, b: FileContent): boolean {
	return (
		a === b ||
		(a instanceof Uint8Array &&
			b instanceof Uint8Array &&
			a.length === b.length &&
			a.every((byte, index) => byte === b[index]))
	)
}
