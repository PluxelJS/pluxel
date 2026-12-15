type Step<T> = { waiting: number; dependents: T[] }

/** Limit ordering to the selected nodes. Teardown supplies the reverse relation. */
function schedule<T>(
	nodes: ReadonlySet<T>,
	before: (id: T) => Iterable<T>,
	blocked?: ReadonlySet<T>,
	external?: {
		onEdge: (id: T, prerequisite: T) => void
		blocked: ReadonlyMap<T, T>
	},
) {
	const pending = new Map<T, Step<T>>()
	for (const id of nodes) pending.set(id, { waiting: 0, dependents: [] })
	const ready: T[] = []
	for (const [id, step] of pending) {
		for (const prerequisite of before(id)) {
			const parent = pending.get(prerequisite)
			if (parent) {
				parent.dependents.push(id)
				step.waiting++
			} else if (external) {
				external.onEdge(id, prerequisite)
			}
		}
		if (step.waiting === 0 && !blocked?.has(id) && !external?.blocked.has(id)) ready.push(id)
	}
	function release(id: T) {
		const step = pending.get(id)!
		pending.delete(id)
		for (const child of step.dependents) {
			const next = pending.get(child)
			if (next && --next.waiting === 0 && !blocked?.has(child) && !external?.blocked.has(child))
				ready.push(child)
		}
	}
	return { pending, ready, release }
}

/** Keep dependency layers independent of task completion order. Only publication sorts ties. */
export function dependencyOrder<T>(
	nodes: ReadonlySet<T>,
	before: (id: T) => Iterable<T>,
	compare?: (left: T, right: T) => number,
): T[] {
	const { ready, release, pending } = schedule(nodes, before)
	const order: T[] = []
	while (ready.length > 0) {
		const layer = ready.splice(0)
		if (compare) layer.sort(compare)
		for (const id of layer) {
			order.push(id)
			release(id)
		}
	}
	if (pending.size > 0) throw new Error('Cannot publish a cyclic Plugin graph')
	return order
}

/**
 * A task may append newly ready nodes before it settles. Subscribe to each task
 * once, even when a slow branch overlaps many short-lived peers.
 */
function drainReady<T, R>(
	ready: T[],
	concurrency: number,
	run: (id: T) => Promise<R>,
	settle?: (id: T, result: R | undefined) => void,
): Promise<void> {
	if (ready.length === 0) return Promise.resolve()
	const drained = Promise.withResolvers<void>()
	let head = 0
	let active = 0
	let failure: { error: unknown } | undefined

	function fillSlots(reserved: number) {
		while (active < concurrency && head + reserved < ready.length && !failure) {
			active++
			void worker()
		}
	}

	async function worker() {
		try {
			while (head < ready.length && !failure) {
				const id = ready[head++]!
				let result: R | undefined
				try {
					result = await run(id)
				} catch {
					// A synchronous throw must also yield before a fan-out starts
					// more workers. PluginService owns the diagnostic.
					await Promise.resolve()
				}
				settle?.(id, result)
				// Keep one task for this worker. A fan-out can use the other slots.
				if (active < concurrency) fillSlots(1)
			}
		} catch (error) {
			// Never admit more work after an internal error or abandon active tasks.
			failure ??= { error }
		} finally {
			if (--active === 0) {
				if (failure) drained.reject(failure.error)
				else drained.resolve()
			}
		}
	}

	fillSlots(0)
	return drained.promise
}

/* ─────────────────────────── Startup Scheduler ─────────────────────────── */

type StartOptions<T> = {
	previousFailures?: readonly T[]
	concurrency?: number
	/** Whether a failed dependency blocks the consumer. Optional ordering edges return false. */
	blocks?: (id: T, dependency: T) => boolean
	/** Called when a node is skipped because one of its dependencies failed. */
	onDependencyBlocked?: (id: T, dependency: T) => void
	onUnscheduled?: (id: T) => void
}

export async function startPluginsTopo<T>(
	getDependencies: (id: T) => readonly T[],
	nodes: ReadonlySet<T>,
	instantiateAndStart: (id: T) => Promise<boolean>,
	opts: StartOptions<T> = {},
): Promise<Set<T>> {
	const failed = new Set(opts.previousFailures)
	const { blocks = () => true, onDependencyBlocked } = opts
	let externalBlocker: Map<T, T> | undefined
	let hasSeedFailure = false
	if (failed.size > 0) {
		externalBlocker = new Map<T, T>()
		for (const id of nodes) {
			if (failed.has(id)) {
				hasSeedFailure = true
				break
			}
		}
	}
	const { pending, ready, release } = schedule(
		nodes,
		getDependencies,
		failed,
		externalBlocker
			? {
					blocked: externalBlocker,
					onEdge: (id, prerequisite) => {
						if (
							!failed.has(id) &&
							!externalBlocker.has(id) &&
							failed.has(prerequisite) &&
							blocks(id, prerequisite)
						) {
							externalBlocker.set(id, prerequisite)
							hasSeedFailure = true
						}
					},
				}
			: undefined,
	)

	const blocked: T[] = []
	function block(id: T, dependency: T) {
		onDependencyBlocked?.(id, dependency)
		if (failed.has(id)) return
		failed.add(id)
		blocked.push(id)
	}

	// Propagate required failures immediately. An optional observer only waits for settlement.
	function propagateFailures() {
		for (const id of blocked) {
			for (const child of pending.get(id)!.dependents) {
				if (blocks(child, id)) block(child, id)
			}
			release(id)
		}
		blocked.length = 0
	}

	// Observe failures from an earlier wave in dependency order without re-scanning edges
	// or rejecting cycles (cyclic nodes remain in pending for onUnscheduled).
	if (hasSeedFailure) {
		const remaining = new Map<T, number>()
		const acyclic: T[] = []
		for (const [id, step] of pending) {
			if (step.waiting === 0) acyclic.push(id)
			else remaining.set(id, step.waiting)
		}
		for (let i = 0; i < acyclic.length; i++) {
			for (const child of pending.get(acyclic[i]!)!.dependents) {
				const left = remaining.get(child)! - 1
				if (left === 0) {
					remaining.delete(child)
					acyclic.push(child)
				} else remaining.set(child, left)
			}
		}
		for (const id of acyclic) {
			if (failed.has(id)) {
				blocked.push(id)
				continue
			}
			if (externalBlocker?.has(id)) block(id, externalBlocker.get(id)!)
		}
		propagateFailures()
	}

	await drainReady(
		ready,
		normalizeConcurrency(opts.concurrency, 8),
		instantiateAndStart,
		(id, ok) => {
			if (ok) release(id)
			else {
				failed.add(id)
				blocked.push(id)
				propagateFailures()
			}
		},
	)
	for (const id of pending.keys()) {
		failed.add(id)
		opts.onUnscheduled?.(id)
	}
	return failed
}

/* ─────────────────────────── Teardown Strategy ─────────────────────────── */

type TeardownStrategyOptions = {
	/**
	 * Bounded concurrency for stopping independent subtrees.
	 * Default is 1 for deterministic sequential teardown.
	 */
	concurrency?: number
}

export async function stopPluginsTopo<T>(
	getDependents: (id: T) => Iterable<T>,
	affected: ReadonlySet<T>,
	stop: (id: T) => Promise<void>,
	opts: TeardownStrategyOptions = {},
): Promise<void> {
	if (affected.size <= 1) return drainReady([...affected], 1, stop)
	const concurrency = normalizeConcurrency(opts.concurrency, 1)
	const { ready, release, pending } = schedule(affected, getDependents)
	await drainReady(ready, concurrency, stop, (id) => release(id))
	// Even an invalid cycle must not leak resources at shutdown.
	if (pending.size > 0) await drainReady([...pending.keys()], concurrency, stop)
}

function normalizeConcurrency(value: number | undefined, fallback: number): number {
	if (value === null || value === undefined) return fallback
	if (!Number.isFinite(value)) return fallback
	const n = Math.floor(value)
	return n >= 1 ? n : 1
}
