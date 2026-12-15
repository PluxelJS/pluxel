import type { GraphSnapshot } from './graph'
import type { NodeKey, Slot } from './indexes'

/** Instances belong to the live generations. A new graph can keep their identities. */
export class Runtime<M = unknown> {
	private readonly resolving = new Set<Slot>()

	constructor(
		readonly graph: GraphSnapshot<M>,
		private readonly instances: Map<NodeKey, unknown> = new Map(),
	) {}

	forGraph(graph: GraphSnapshot<M>): Runtime<M> {
		return graph === this.graph ? this : new Runtime(graph, this.instances)
	}

	peekByKey<T>(nodeKey: NodeKey): T | undefined {
		return this.instances.get(nodeKey) as T | undefined
	}

	ensureByKey<T>(nodeKey: NodeKey): T {
		const slot = this.graph.slotOf(nodeKey)
		if (slot === undefined) throw new Error('Unknown node key')
		const cached = this.instances.get(nodeKey)
		if (cached !== undefined || this.instances.has(nodeKey)) return cached as T

		// The input cursor also records the constructor argument order, including repeated tokens.
		const stack = [this.begin(slot)]
		try {
			for (;;) {
				const frame = stack[stack.length - 1]!
				const next = frame.deps[frame.inputs.length]
				if (next !== undefined) {
					const key = this.graph.keyOf(next)!
					const value = this.instances.get(key)
					if (value !== undefined || this.instances.has(key)) frame.inputs.push(value)
					else stack.push(this.begin(next))
					continue
				}
				const instance = this.graph.createAtSlot(frame.slot, frame.inputs)
				this.instances.set(frame.key, instance)
				this.resolving.delete(frame.slot)
				stack.pop()
				if (stack.length === 0) return instance as T
				stack[stack.length - 1]!.inputs.push(instance)
			}
		} finally {
			// A failed constructor can be retried. Its completed providers stay live.
			for (const frame of stack) this.resolving.delete(frame.slot)
		}
	}

	private begin(slot: Slot) {
		if (this.resolving.has(slot)) throw new Error('Unexpected runtime cycle')
		this.resolving.add(slot)
		return {
			slot,
			key: this.graph.keyOf(slot)!,
			deps: this.graph.depSlotsOf(slot),
			inputs: [] as unknown[],
		}
	}

	delete(node: NodeKey): void {
		this.instances.delete(node)
	}

	deleteMany(nodes: Iterable<NodeKey>): void {
		for (const node of nodes) this.instances.delete(node)
	}
}
