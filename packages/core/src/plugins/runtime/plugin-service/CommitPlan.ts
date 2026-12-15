import type { PluginNodeSlot } from '../identity'
import type { PluginGraph, PluginGraphDelta } from '../PluginDefinitions'
import type { PluginLifecycleReport } from './LifecycleReport'
import type { RuntimeUpdateCommitMeta, RuntimeUpdateReason } from './RuntimeUpdateTransaction'

export type PluginReplacement = { readonly from: PluginNodeSlot; readonly to: PluginNodeSlot }

export type PluginCommitChanges = {
	readonly added: readonly PluginNodeSlot[]
	readonly replaced: readonly PluginReplacement[]
	readonly removed: readonly PluginNodeSlot[]
	readonly restarted: readonly PluginNodeSlot[]
	/**
	 * Plugins whose runtime availability may have changed in this commit.
	 *
	 * This includes anything that was stopped or (re)started (adds, replaces, restarts, retries).
	 * Useful for efficient instance observers.
	 */
	readonly availabilityChanged: readonly PluginNodeSlot[]
}

export type RuntimeUpdateCommitSummary = {
	readonly reason?: RuntimeUpdateReason
}

export interface CommitSummary {
	readonly pluginChanges: PluginCommitChanges
	readonly runtimeUpdate: RuntimeUpdateCommitSummary
	readonly lifecycleReport: PluginLifecycleReport
}

export type CommitExecutionPlan = {
	readonly added: readonly PluginNodeSlot[]
	readonly replaced: readonly PluginNodeSlot[]
	readonly removed: readonly PluginNodeSlot[]
	readonly toStop: Set<PluginNodeSlot>
	readonly toStart: Set<PluginNodeSlot>
	readonly toStopSlots: Set<number>
	readonly toStartSlots: Set<number>
}

export const EMPTY_PLUGIN_COMMIT_CHANGES: PluginCommitChanges = Object.freeze({
	added: Object.freeze([]) as readonly PluginNodeSlot[],
	replaced: Object.freeze([]) as readonly PluginReplacement[],
	removed: Object.freeze([]) as readonly PluginNodeSlot[],
	restarted: Object.freeze([]) as readonly PluginNodeSlot[],
	availabilityChanged: Object.freeze([]) as readonly PluginNodeSlot[],
})

export function createCommitExecutionPlan(args: {
	oldGraph: PluginGraph
	graph: PluginGraph
	delta: PluginGraphDelta
	restartRequested: Set<PluginNodeSlot>
	pendingStart: Iterable<PluginNodeSlot>
}): CommitExecutionPlan {
	const { oldGraph, graph, delta, restartRequested, pendingStart } = args
	const { added, replaced, removed } = delta
	const toStop = new Set(removed)
	const toStart = new Set<PluginNodeSlot>()
	for (const node of replaced) {
		toStop.add(node)
		toStart.add(node)
	}
	for (const node of added) toStart.add(node)
	// Compare actual constructor inputs once, after all override and token edits. Graph slots
	// are stable across these snapshots, including distinct forks of one definition.
	for (const node of delta.affected) {
		const before = oldGraph.slotOf(node)
		const after = graph.slotOf(node)
		if (before === undefined || after === undefined) continue
		const previous = oldGraph.depSlotsOf(before)
		const next = graph.depSlotsOf(after)
		if (previous.length !== next.length || previous.some((slot, index) => slot !== next[index])) {
			restartRequested.add(node)
		}
	}
	for (const node of restartRequested) {
		if (oldGraph.has(node)) toStop.add(node)
		if (graph.has(node)) toStart.add(node)
	}

	// Retry previously failed plugins opportunistically on any later commit.
	for (const node of pendingStart) {
		if (!toStop.has(node) && graph.has(node)) toStart.add(node)
	}

	return {
		added,
		replaced,
		removed,
		toStop,
		toStart,
		toStopSlots: collectExistingSlots(oldGraph, toStop),
		toStartSlots: collectExistingSlots(graph, toStart),
	}
}

export function createPluginCommitChanges(
	plan: CommitExecutionPlan,
	failed: ReadonlySet<PluginNodeSlot>,
): PluginCommitChanges {
	const availabilityChanged = new Set(plan.toStop)
	for (const node of plan.toStart) availabilityChanged.add(node)
	return Object.freeze({
		added: Object.freeze([...plan.added]),
		replaced: Object.freeze(plan.replaced.map((node) => Object.freeze({ from: node, to: node }))),
		removed: Object.freeze([...plan.removed]),
		restarted: Object.freeze(collectRestartedSummary(plan, failed)),
		availabilityChanged: Object.freeze([...availabilityChanged]),
	})
}

export function createRuntimeUpdateSummary(
	meta: RuntimeUpdateCommitMeta | null,
): RuntimeUpdateCommitSummary {
	return Object.freeze(meta ? { reason: meta.reason } : {})
}

function collectExistingSlots(graph: PluginGraph, ids: Iterable<PluginNodeSlot>): Set<number> {
	const slots = new Set<number>()
	for (const id of ids) {
		const slot = graph.slotOf(id)
		if (slot !== undefined) slots.add(slot)
	}
	return slots
}

function collectRestartedSummary(
	plan: CommitExecutionPlan,
	failed: ReadonlySet<PluginNodeSlot>,
): PluginNodeSlot[] {
	const structural = new Set(plan.added)
	for (const node of plan.replaced) structural.add(node)
	const restarted: PluginNodeSlot[] = []
	for (const node of plan.toStart) {
		if (!structural.has(node) && !failed.has(node)) restarted.push(node)
	}
	return restarted
}
