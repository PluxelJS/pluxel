const OBSERVER_DEADLINE_MS = 10_000

export async function waitForObserver(
	result: PromiseLike<unknown>,
	closed?: PromiseLike<void>,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		await Promise.race([
			result,
			...(closed ? [closed] : []),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new Error('Workbench observer timed out')),
					OBSERVER_DEADLINE_MS,
				)
				timer.unref?.()
			}),
		])
	} finally {
		if (timer !== undefined) clearTimeout(timer)
	}
}
