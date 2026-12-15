import { createErr, createOk, type Result } from 'option-t/plain_result'
import { GraphBuildError, type GraphBuildIssue } from './errors'
import {
	MutableTokenIndex,
	NodeKeySlotRegistry,
	SlotTable,
	type NodeKey,
	type Slot,
	type Token,
	type TokenIndex,
} from './indexes'

export type ProviderDecl<M = unknown> = {
	key: NodeKey
	tokens?: readonly Token[]
	deps?: readonly Token[]
	/** Missing optional inputs are allowed. They affect ordering, never constructor arguments. */
	optionalDeps?: readonly Token[]
	meta?: M
	create: (...deps: readonly unknown[]) => unknown
}

type GraphDeclaration<M> = Readonly<{ key: NodeKey; meta: M | undefined }>

type Declaration<M> = {
	node: GraphDeclaration<M>
	/** The first token is always the key. Only aliases need entries in the owner index. */
	tokens: readonly Token[]
	deps: readonly Token[]
	optionalDeps: readonly Token[]
	create: ProviderDecl<M>['create']
}

export type GraphDelta<K extends NodeKey = NodeKey> = {
	added: readonly K[]
	removed: readonly K[]
	/** Same key, different declaration. The lifecycle owner identifies implementation changes. */
	replaced: readonly K[]
	/** Edited declarations and direct consumers whose token owner changed. */
	affected: readonly K[]
}

type GraphBuild<M> = {
	graph: GraphSnapshot<M>
	delta: GraphDelta
	commit(): GraphSnapshot<M>
}

const empty = Object.freeze([] as const)

function normalize<M>(decl: ProviderDecl<M>): Declaration<M> {
	const tokens = [decl.key]
	for (const token of decl.tokens ?? empty) {
		if (!tokens.includes(token)) tokens.push(token)
	}
	return {
		node: Object.freeze({ key: decl.key, meta: decl.meta }),
		tokens,
		deps: decl.deps?.length ? [...decl.deps] : empty,
		optionalDeps: decl.optionalDeps?.length ? [...decl.optionalDeps] : empty,
		create: decl.create,
	}
}

function sameInputs(a: readonly unknown[], b: readonly unknown[]): boolean {
	if (a === b) return true
	if (a.length !== b.length) return false
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false
	}
	return true
}

function sameDeclaration<M>(a: Declaration<M> | undefined, b: Declaration<M> | undefined): boolean {
	return (
		a === b ||
		(!!a &&
			!!b &&
			a.node.meta === b.node.meta &&
			a.create === b.create &&
			sameInputs(a.tokens, b.tokens) &&
			sameInputs(a.deps, b.deps) &&
			sameInputs(a.optionalDeps, b.optionalDeps))
	)
}

type Edges = {
	inputs: SlotTable<readonly Slot[]>
	dependents: SlotTable<readonly Slot[]>
	consumers: TokenIndex<readonly Slot[]>
}

function emptyEdges(): Edges {
	return { inputs: new SlotTable(), dependents: new SlotTable(), consumers: new Map() }
}

type GraphTables<M> = {
	declarations: SlotTable<Declaration<M>>
	count: number
	owners: TokenIndex<Slot>
	required: Edges
	optional: Edges
}

function mergeSlots(first: readonly Slot[], second: readonly Slot[]): readonly Slot[] {
	if (first.length === 0) return second
	if (second.length === 0) return first
	const out = [...first]
	for (const slot of second) if (!out.includes(slot)) out.push(slot)
	return out
}

function slotOf<M>(
	slots: NodeKeySlotRegistry,
	declarations: SlotTable<Declaration<M>>,
	key: NodeKey,
): Slot | undefined {
	const slot = slots.lookup(key)
	return slot !== undefined && declarations.get(slot) ? slot : undefined
}

/** Read-only view of a single publication. The shared key registry can grow, membership cannot. */
export class GraphSnapshot<M = unknown> {
	constructor(
		readonly revision: number,
		private readonly slots: NodeKeySlotRegistry,
		private readonly tables: GraphTables<M>,
	) {}

	resolve(token: Token): NodeKey | undefined {
		const slot = this.resolveSlot(token)
		return slot === undefined ? undefined : this.keyOf(slot)
	}

	resolveSlot(token: Token): Slot | undefined {
		return this.tables.owners.get(token) ?? this.slotOf(token)
	}

	has(key: NodeKey): boolean {
		return this.slotOf(key) !== undefined
	}

	declaration(key: NodeKey): GraphDeclaration<M> | undefined {
		const slot = this.slots.lookup(key)
		return slot === undefined ? undefined : this.declarationAtSlot(slot)
	}

	hasRequiredDependency(consumer: NodeKey, provider: NodeKey): boolean {
		const from = this.slotOf(consumer)
		const to = this.slotOf(provider)
		return from !== undefined && to !== undefined && this.depSlotsOf(from).includes(to)
	}

	*keys(): IterableIterator<NodeKey> {
		for (let slot = 0; slot < this.slotCount(); slot++) {
			const key = this.keyOf(slot)
			if (key !== undefined) yield key
		}
	}

	slotOf(key: NodeKey): Slot | undefined {
		return slotOf(this.slots, this.tables.declarations, key)
	}

	keyOf(slot: Slot): NodeKey | undefined {
		return this.declarationAtSlot(slot)?.key
	}

	slotCount(): number {
		return this.tables.declarations.length
	}

	activeCount(): number {
		return this.tables.count
	}

	declarationAtSlot(slot: Slot): GraphDeclaration<M> | undefined {
		return this.tables.declarations.get(slot)?.node
	}

	createAtSlot(slot: Slot, inputs: readonly unknown[]): unknown {
		const { create } = this.tables.declarations.get(slot)!
		return create(...inputs)
	}

	depSlotsOf(slot: Slot): readonly Slot[] {
		return this.tables.required.inputs.get(slot) ?? empty
	}

	dependentSlotsOf(slot: Slot): readonly Slot[] {
		return this.tables.required.dependents.get(slot) ?? empty
	}

	optionalDepSlotsOf(slot: Slot): readonly Slot[] {
		return this.tables.optional.inputs.get(slot) ?? empty
	}

	optionalDependentSlotsOf(slot: Slot): readonly Slot[] {
		return this.tables.optional.dependents.get(slot) ?? empty
	}

	orderDepSlotsOf(slot: Slot): readonly Slot[] {
		return mergeSlots(this.depSlotsOf(slot), this.optionalDepSlotsOf(slot))
	}

	orderDependentSlotsOf(slot: Slot): readonly Slot[] {
		return mergeSlots(this.dependentSlotsOf(slot), this.optionalDependentSlotsOf(slot))
	}

	tokenConsumerSlotsOf(token: Token): readonly Slot[] {
		return this.tables.required.consumers.get(token) ?? empty
	}

	optionalTokenConsumerSlotsOf(token: Token): readonly Slot[] {
		return this.tables.optional.consumers.get(token) ?? empty
	}
}

type Snapshot<M> = { graph: GraphSnapshot<M>; tables: GraphTables<M> }

function snapshot<M>(
	revision: number,
	slots: NodeKeySlotRegistry,
	tables: GraphTables<M>,
): Snapshot<M> {
	return { graph: new GraphSnapshot(revision, slots, tables), tables }
}

type Edits<M> = ReadonlyMap<Slot, Declaration<M> | undefined>

// Withdraw all edited aliases before assigning any of them. A token swap is independent of edit order.
function updateOwners<M>(
	previous: Snapshot<M>,
	slots: NodeKeySlotRegistry,
	edits: Edits<M>,
	declarations: SlotTable<Declaration<M>>,
	affected: Set<Slot>,
	issues: GraphBuildIssue[],
): TokenIndex<Slot> {
	const { tables, graph } = previous
	const touched = new Set<Token>()
	let owners: MutableTokenIndex<Slot> | undefined
	for (const [slot, after] of edits) {
		const before = tables.declarations.get(slot)
		if (sameInputs(before?.tokens ?? empty, after?.tokens ?? empty)) continue
		if (before) {
			for (const token of before.tokens) touched.add(token)
			for (let i = 1; i < before.tokens.length; i++) {
				owners ??= new MutableTokenIndex(tables.owners)
				owners.delete(before.tokens[i]!)
			}
		}
		if (after) for (const token of after.tokens) touched.add(token)
	}
	if (touched.size === 0) return tables.owners
	for (const [slot, after] of edits) {
		if (!after || !touched.has(after.node.key)) continue
		for (const token of after.tokens) {
			const owner = (owners ?? tables.owners).get(token) ?? slotOf(slots, declarations, token)
			if (owner !== undefined && owner !== slot) {
				issues.push({
					kind: 'token_conflict',
					token,
					owners: [declarations.get(owner)!.node.key, after.node.key],
				})
			} else if (token !== after.node.key) {
				owners ??= new MutableTokenIndex(tables.owners)
				owners.set(token, slot)
			}
		}
	}
	const result = owners?.finish() ?? tables.owners
	if (graph.activeCount() > 0) {
		for (const token of touched) {
			if (graph.resolveSlot(token) === (result.get(token) ?? slotOf(slots, declarations, token)))
				continue
			for (const consumer of graph.tokenConsumerSlotsOf(token)) affected.add(consumer)
			for (const consumer of graph.optionalTokenConsumerSlotsOf(token)) affected.add(consumer)
		}
	}
	return result
}

// Clone a reverse list only on its first edit. Sets preserve insertion order and avoid
// scanning a shared provider's entire fan-out for every consumer that moves.
class ConsumerEdits<K> {
	private readonly changes = new Map<K, Set<Slot>>()

	constructor(private readonly base: { get(key: K): readonly Slot[] | undefined }) {}

	edit(key: K): Set<Slot> {
		let consumers = this.changes.get(key)
		if (!consumers) {
			consumers = new Set(this.base.get(key))
			this.changes.set(key, consumers)
		}
		return consumers
	}

	apply(index: { set(key: K, consumers: readonly Slot[] | undefined): void }): void {
		for (const [key, consumers] of this.changes) {
			index.set(key, consumers.size === 0 ? undefined : Object.freeze([...consumers]))
		}
	}
}

// Required input positions are constructor arguments. Optional inputs are distinct ordering edges.
function updateEdges<M>(
	kind: 'deps' | 'optionalDeps',
	previous: GraphTables<M>,
	declarations: SlotTable<Declaration<M>>,
	affected: ReadonlySet<Slot>,
	resolve: (token: Token) => Slot | undefined,
	issues: GraphBuildIssue[],
): Edges {
	const required = kind === 'deps'
	const base = required ? previous.required : previous.optional
	const inputs = base.inputs.mutate()
	const dependents = base.dependents.mutate()
	const byProvider = new ConsumerEdits<Slot>(base.dependents)
	let byToken: ConsumerEdits<Token> | undefined
	for (const slot of affected) {
		const before = previous.declarations.get(slot)?.[kind] ?? empty
		const after = declarations.get(slot)
		const tokens = after?.[kind] ?? empty
		if (before.length === 0 && tokens.length === 0) continue

		// Keep the token index even for an unresolved optional input. It can acquire an owner later.
		if (!sameInputs(before, tokens)) {
			byToken ??= new ConsumerEdits<Token>(base.consumers)
			for (const token of before) byToken.edit(token).delete(slot)
			for (const token of tokens) byToken.edit(token).add(slot)
		}
		const resolved: Slot[] = []
		for (const token of tokens) {
			const provider = resolve(token)
			if (provider === undefined) {
				if (required) issues.push({ kind: 'missing_dependency', nodeKey: after!.node.key, token })
			} else if (required || !resolved.includes(provider)) resolved.push(provider)
		}
		const old = base.inputs.get(slot) ?? empty
		if (sameInputs(old, resolved)) continue
		for (const provider of old) byProvider.edit(provider).delete(slot)
		for (const provider of resolved) byProvider.edit(provider).add(slot)
		inputs.set(slot, resolved.length > 0 ? Object.freeze(resolved) : undefined)
	}
	byProvider.apply(dependents)
	let consumers = base.consumers
	if (byToken) {
		const index = new MutableTokenIndex(consumers)
		byToken.apply(index)
		consumers = index.finish()
	}
	return { inputs: inputs.finish(), dependents: dependents.finish(), consumers }
}

function checkCycles<M>(
	graph: GraphSnapshot<M>,
	affected: ReadonlySet<Slot>,
	issues: GraphBuildIssue[],
): void {
	// A new cycle must include an edited input. A position is the active path index, -1 means done.
	const positions: number[] = []
	const path: { slot: Slot; deps: readonly Slot[]; next: number }[] = []
	const enter = (slot: Slot) => {
		positions[slot] = path.length
		path.push({ slot, deps: graph.orderDepSlotsOf(slot), next: 0 })
	}
	for (const root of affected) {
		if (positions[root] !== undefined || !graph.declarationAtSlot(root)) continue
		enter(root)
		while (path.length > 0) {
			const frame = path[path.length - 1]!
			const dep = frame.deps[frame.next++]
			if (dep === undefined) {
				positions[frame.slot] = -1
				path.pop()
				continue
			}
			const position = positions[dep]
			if (position === undefined) enter(dep)
			else if (position >= 0) {
				const chain = path.slice(position).map(({ slot }) => graph.keyOf(slot)!)
				chain.push(graph.keyOf(dep)!)
				issues.push({ kind: 'circular_dependency', chain })
			}
		}
	}
}

function buildSnapshot<M>(
	previous: Snapshot<M>,
	slots: NodeKeySlotRegistry,
	edits: Edits<M>,
): Result<{ next: Snapshot<M>; delta: GraphDelta }, GraphBuildError> {
	const added: NodeKey[] = []
	const removed: NodeKey[] = []
	const replaced: NodeKey[] = []
	const nodes = previous.tables.declarations.mutate()
	for (const [slot, after] of edits) {
		const before = previous.tables.declarations.get(slot)
		if (before && !after) removed.push(before.node.key)
		else if (!before && after) added.push(after.node.key)
		else if (before && after && !sameDeclaration(before, after)) replaced.push(after.node.key)
		nodes.set(slot, after)
	}

	const declarations = nodes.finish()
	const issues: GraphBuildIssue[] = []
	const affected = new Set(edits.keys())
	const owners = updateOwners(previous, slots, edits, declarations, affected, issues)
	const resolve = (token: Token) => owners.get(token) ?? slotOf(slots, declarations, token)
	const required = updateEdges('deps', previous.tables, declarations, affected, resolve, issues)
	const optional = updateEdges(
		'optionalDeps',
		previous.tables,
		declarations,
		affected,
		resolve,
		issues,
	)
	if (issues.length > 0) return createErr(new GraphBuildError(issues))

	const next = snapshot(previous.graph.revision + 1, slots, {
		declarations,
		owners,
		required,
		optional,
		count: previous.graph.activeCount() + added.length - removed.length,
	})
	checkCycles(next.graph, affected, issues)
	if (issues.length > 0) return createErr(new GraphBuildError(issues))
	const keys: NodeKey[] = []
	for (const slot of affected) {
		const key = next.graph.keyOf(slot) ?? previous.graph.keyOf(slot)
		if (key !== undefined) keys.push(key)
	}
	return createOk({ next, delta: { added, removed, replaced, affected: keys } })
}

export class DraftGraph<M = unknown> {
	private readonly slots = new NodeKeySlotRegistry()
	private committed = snapshot<M>(0, this.slots, {
		declarations: new SlotTable(),
		count: 0,
		owners: new Map(),
		required: emptyEdges(),
		optional: emptyEdges(),
	})
	/** An explicit undefined withdraws the committed declaration at this slot. */
	private readonly edits = new Map<Slot, Declaration<M> | undefined>()
	private prepared?: Result<GraphBuild<M>, GraphBuildError>

	get graph(): GraphSnapshot<M> {
		return this.committed.graph
	}

	hasPendingChanges(): boolean {
		return this.edits.size > 0
	}

	private current(slot: Slot): Declaration<M> | undefined {
		return this.edits.has(slot)
			? this.edits.get(slot)
			: this.committed.tables.declarations.get(slot)
	}

	put(decl: ProviderDecl<M>): void {
		const slot = this.slots.intern(decl.key)
		const normalized = normalize(decl)
		if (sameDeclaration(this.current(slot), normalized)) return
		this.edits.set(slot, normalized)
		this.prepared = undefined
	}

	remove(key: NodeKey): void {
		const slot = this.slots.lookup(key)
		if (slot === undefined || !this.current(slot)) return
		this.edits.set(slot, undefined)
		this.prepared = undefined
	}

	reset(): void {
		this.edits.clear()
		this.prepared = undefined
	}

	/** Follow required edges in the draft, including bindings changed since the last publication. */
	collectCascadeTargets(node: NodeKey): Set<NodeKey> {
		const root = this.slots.lookup(node)
		const affected = new Set<NodeKey>()
		if (root === undefined || !this.current(root)) return affected
		const slots = new Set([root])
		if (this.edits.size === 0) {
			for (const slot of slots) {
				affected.add(this.graph.keyOf(slot)!)
				for (const dependent of this.graph.dependentSlotsOf(slot)) slots.add(dependent)
			}
			return affected
		}
		const staged = new Map<Token, Slot[]>()
		for (const [slot, declaration] of this.edits) {
			if (!declaration) continue
			for (const token of declaration.deps) {
				const consumers = staged.get(token)
				if (consumers) consumers.push(slot)
				else staged.set(token, [slot])
			}
		}
		for (const slot of slots) {
			const declaration = this.current(slot)!
			affected.add(declaration.node.key)
			for (const token of declaration.tokens) {
				for (const consumer of this.graph.tokenConsumerSlotsOf(token)) {
					if (!this.edits.has(consumer)) slots.add(consumer)
				}
				for (const consumer of staged.get(token) ?? empty) slots.add(consumer)
			}
		}
		return affected
	}

	build(): Result<GraphBuild<M>, GraphBuildError> {
		if (this.prepared) return this.prepared
		if (this.edits.size === 0) {
			return createOk({
				graph: this.graph,
				delta: { added: empty, removed: empty, replaced: empty, affected: empty },
				commit: () => this.graph,
			})
		}

		const result = buildSnapshot(this.committed, this.slots, this.edits)
		if (!result.ok) return (this.prepared = createErr(result.err))
		const { next, delta } = result.val
		const build: GraphBuild<M> = {
			graph: next.graph,
			delta,
			commit: () => {
				if (this.prepared?.ok && this.prepared.val === build) this.edits.clear()
				else {
					// Later edits describe the desired draft relative to the old publication.
					// Rebase only the slots touched by this candidate, including reverted inputs.
					for (const key of delta.affected) {
						const slot = this.slots.lookup(key)!
						const current = this.current(slot)
						if (sameDeclaration(current, next.tables.declarations.get(slot)))
							this.edits.delete(slot)
						else this.edits.set(slot, current)
					}
				}
				this.committed = next
				this.prepared = undefined
				return next.graph
			},
		}
		return (this.prepared = createOk(build))
	}
}
