/** Publish an in-flight drain before calling user code, including on engines without Promise.withResolvers. */
export function createDeferred() {
	let resolve!: () => void
	let reject!: (error: unknown) => void
	const promise = new Promise<void>((complete, fail) => {
		resolve = complete
		reject = fail
	})
	return { promise, resolve, reject }
}

export type Deferred = ReturnType<typeof createDeferred>
