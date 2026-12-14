import { createDeferred } from '../../internal/deferred'

/* ─────────────────────────── Init Plan ─────────────────────────── */

export type InitPlan<T> = {
	/** All planned nodes (excludes leftovers/cycles). */
	nodes: T[]
	leftovers: Set<T>
	/** Resolved dependency list for each node (may include deps outside `nodes`). */
	dependencies: Map<T, readonly T[]>
	/** Adjacency within `nodes`: dep -> dependents. */
	graph: Map<T, T[]>
	/** Initial in-degree within `nodes`. */
	inDegree: Map<T, number>
}

export function computeInitPlan<T>(
	plugins: Iterable<T>,
	getDependencies: (id: T) => readonly T[],
): InitPlan<T> {
	const inDegree = new Map<T, number>()
	const graph = new Map<T, T[]>()
	const dependencies = new Map<T, readonly T[]>()

	for (const id of plugins) {
		inDegree.set(id, 0)
		graph.set(id, [])
	}

	for (const id of inDegree.keys()) {
		const deps = getDependencies(id)
		dependencies.set(id, deps)
		for (const dep of deps) {
			if (!inDegree.has(dep)) continue
			inDegree.set(id, inDegree.get(id)! + 1)
			graph.get(dep)!.push(id)
		}
	}

	// Copy because topological planning mutates degrees while the scheduler needs the originals.
	const remaining = new Map(inDegree)

	const nodes: T[] = []
	for (const [id, degree] of remaining) {
		if (degree === 0) nodes.push(id)
	}
	// The planned order is also the FIFO frontier as new nodes become ready.
	for (const id of nodes) {
		for (const dependent of graph.get(id)!) {
			const degree = remaining.get(dependent)! - 1
			remaining.set(dependent, degree)
			if (degree === 0) nodes.push(dependent)
		}
	}

	const leftovers = new Set<T>()
	for (const [id, degree] of remaining) {
		if (degree === 0) continue
		leftovers.add(id)
		inDegree.delete(id)
		graph.delete(id)
	}
	if (leftovers.size > 0) {
		for (const [id, children] of graph) {
			graph.set(
				id,
				children.filter((child) => !leftovers.has(child)),
			)
		}
	}
	return { nodes, leftovers, dependencies, graph, inDegree }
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
	const drained = createDeferred()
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

export type StartOptions<T> = {
	previousFailures?: readonly T[]
	concurrency?: number
	/** Whether a failed dependency blocks the consumer. Optional ordering edges return false. */
	blocks?: (id: T, dependency: T) => boolean
	/** Called when a node is skipped because one of its dependencies failed. */
	onDependencyBlocked?: (id: T, dependency: T) => void
}

export async function startPluginsTopo<T>(
	plan: InitPlan<T>,
	instantiateAndStart: (id: T) => Promise<boolean>,
	opts: StartOptions<T> = {},
): Promise<Set<T>> {
	const failed = new Set<T>(plan.leftovers)
	if (opts.previousFailures) for (const id of opts.previousFailures) failed.add(id)
	const { blocks = () => true, onDependencyBlocked } = opts
	const remaining = new Map(plan.inDegree)
	const ready: T[] = []
	const blocked: T[] = []

	function block(id: T, dependency: T) {
		onDependencyBlocked?.(id, dependency)
		if (failed.has(id)) return
		failed.add(id)
		blocked.push(id)
	}

	function complete(id: T, ok: boolean) {
		for (const child of plan.graph.get(id)!) {
			if (!ok && blocks(child, id)) block(child, id)
			const count = remaining.get(child)! - 1
			remaining.set(child, count)
			if (count === 0 && !failed.has(child)) ready.push(child)
		}
	}

	// A blocked node settles immediately. Its required dependents fail, but
	// ordering-only edges still need to be released, even in a long chain.
	function propagateFailures() {
		for (const id of blocked) complete(id, false)
		blocked.length = 0
	}

	for (const id of plan.nodes) {
		if (failed.has(id)) {
			blocked.push(id)
			continue
		}
		if (failed.size > 0) {
			for (const dep of plan.dependencies.get(id)!) {
				if (!remaining.has(dep) && failed.has(dep) && blocks(id, dep)) {
					block(id, dep)
					break
				}
			}
		}
		if (remaining.get(id) === 0 && !failed.has(id)) ready.push(id)
	}
	propagateFailures()

	await drainReady(
		ready,
		normalizeConcurrency(opts.concurrency, 8),
		instantiateAndStart,
		(id, ok) => {
			if (!ok) failed.add(id)
			complete(id, !!ok)
			if (!ok) propagateFailures()
		},
	)
	return failed
}

/* ─────────────────────────── Teardown Strategy ─────────────────────────── */

export type TeardownStrategyOptions = {
	/**
	 * Bounded concurrency for stopping independent subtrees.
	 * Default is 1 for deterministic sequential teardown.
	 */
	concurrency?: number
}

export async function stopPluginsTopo<T>(
	getDependents: ((id: T) => Iterable<T>) | undefined,
	affected: Set<T>,
	stop: (id: T) => Promise<void>,
	opts: TeardownStrategyOptions = {},
): Promise<void> {
	if (!getDependents || affected.size === 0) return
	if (affected.size === 1) return drainReady([...affected], 1, stop)

	const concurrency = normalizeConcurrency(opts.concurrency, 1)

	// Reverse-topo scheduler:
	// - a node becomes "ready to stop" once all of its affected dependents are stopped.
	// - default concurrency=1 preserves deterministic sequential teardown.
	const remainingChildren = new Map<T, number>()
	const parents = new Map<T, T[]>()

	for (const id of affected) {
		remainingChildren.set(id, 0)
		parents.set(id, [])
	}

	for (const id of affected) {
		const children = getDependents(id)
		for (const child of children) {
			if (!affected.has(child)) continue
			remainingChildren.set(id, (remainingChildren.get(id) ?? 0) + 1)
			parents.get(child)!.push(id)
		}
	}

	const ready: T[] = []
	for (const [id, count] of remainingChildren) {
		if (count === 0) ready.push(id)
	}

	await drainReady(ready, concurrency, stop, (id) => {
		remainingChildren.delete(id)
		for (const parent of parents.get(id)!) {
			const count = remainingChildren.get(parent)! - 1
			remainingChildren.set(parent, count)
			if (count === 0) ready.push(parent)
		}
	})
	// Only a cycle can exhaust the frontier with nodes left. Preserve insertion
	// order for sequential cleanup and the same concurrency cap for parallel cleanup.
	if (remainingChildren.size > 0) {
		await drainReady([...remainingChildren.keys()], concurrency, stop)
	}
}

function normalizeConcurrency(value: number | undefined, fallback: number): number {
	if (value === null || value === undefined) return fallback
	if (!Number.isFinite(value)) return fallback
	const n = Math.floor(value)
	return n >= 1 ? n : 1
}
