import { GraphBuildError, type GraphBuildIssue } from './errors'
import { createErr, createOk, type Result } from 'option-t/plain_result'

export type NodeKey = string | symbol | object
export type Token = NodeKey

type ProviderFactory = (...deps: readonly unknown[]) => unknown

export type ProviderDecl<M = unknown> = {
	key: NodeKey
	tokens?: readonly Token[]
	deps?: readonly Token[]
	/** Soft ordering/restart edges. Missing providers do not fail graph verification or DI activation. */
	optionalDeps?: readonly Token[]
	meta?: M
	create: ProviderFactory
}

type NormalizedProviderDecl<M> = {
	key: NodeKey
	explicitTokens: readonly Token[]
	tokens: readonly Token[]
	deps: readonly Token[]
	optionalDeps: readonly Token[]
	meta: M | undefined
	create: ProviderFactory
}

type GraphDeclaration<M> = Pick<NormalizedProviderDecl<M>, 'key' | 'meta'>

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
	runtime: Runtime<M>
	commit(replacements?: readonly NodeKey[]): GraphSnapshot<M>
}

type Activator = (runtime: Runtime<any>) => unknown
type Slot = number
type TokenOwnerLookup = Pick<TokenIndex<Slot>, 'get'>
class SlotColors {
	private readonly values: number[] = []

	get(slot: Slot): number {
		return this.values[slot] ?? 0
	}

	set(slot: Slot, color: number): void {
		this.values[slot] = color
	}

	has(slot: Slot): boolean {
		return this.values[slot] !== undefined
	}
}

type DraftState<M = unknown> = {
	base: SlotTable<NormalizedProviderDecl<M>>
	changes: Map<Slot, NormalizedProviderDecl<M> | undefined>
	slotLimit: number
	activeCount: number
}
type PreviewCache<M = unknown> = {
	builtAtVersion: number
	builtState: DraftState<M>
	result: Result<{ graph: GraphSnapshot<M>; delta: GraphDelta }, GraphBuildError>
}
const emptyArray = [] as const
const indexCompactionMinChanges = 64
const deletedMapValue: unique symbol = Symbol('deleted-map-value')
const slotTableBits = 6
const slotTableBranch = 1 << slotTableBits
const slotTableMask = slotTableBranch - 1
const slotTableMaxLength = slotTableBranch ** 4

type SlotTableLeaf<T> = Array<T | undefined>
type SlotTableLevel1<T> = Array<SlotTableLeaf<T> | undefined>
type SlotTableLevel2<T> = Array<SlotTableLevel1<T> | undefined>
type SlotTableRoot<T> = Array<SlotTableLevel2<T> | undefined>

/**
 * Immutable, fixed-depth radix table specialized for dense numeric graph slots.
 *
 * Reads take four bounded array lookups. A batch update clones only the at-most-64-entry nodes
 * on paths that contain changed slots; its work is independent of the total graph size.
 */
class SlotTable<T> {
	constructor(
		private readonly root: SlotTableRoot<T>,
		public readonly length: number,
	) {}

	static empty<T>(): SlotTable<T> {
		return new SlotTable<T>([], 0)
	}

	static fromArray<T>(values: readonly (T | undefined)[]): SlotTable<T> {
		const builder = SlotTable.empty<T>().mutate()
		for (let slot = 0; slot < values.length; slot++) {
			const value = values[slot]
			if (value !== undefined) builder.set(slot, value)
		}
		return builder.finish(values.length)
	}

	get(slot: Slot): T | undefined {
		if (!Number.isInteger(slot) || slot < 0 || slot >= this.length) return undefined
		const rootIndex = slot >>> (slotTableBits * 3)
		const level2Index = (slot >>> (slotTableBits * 2)) & slotTableMask
		const level1Index = (slot >>> slotTableBits) & slotTableMask
		return this.root[rootIndex]?.[level2Index]?.[level1Index]?.[slot & slotTableMask]
	}

	mutate(): SlotTableBuilder<T> {
		return new SlotTableBuilder(this, this.root)
	}
}

class SlotTableBuilder<T> {
	private readonly root: SlotTableRoot<T>
	private readonly mutableLevel2 = new Map<number, SlotTableLevel2<T>>()
	private readonly mutableLevel1 = new Map<number, SlotTableLevel1<T>>()
	private readonly mutableLeaves = new Map<number, SlotTableLeaf<T>>()
	private changed = false
	private highestChangedSlot = -1

	constructor(
		private readonly base: SlotTable<T>,
		root: SlotTableRoot<T>,
	) {
		this.root = root.slice()
	}

	get(slot: Slot): T | undefined {
		if (!Number.isInteger(slot) || slot < 0 || slot >= slotTableMaxLength) return undefined
		const rootIndex = slot >>> (slotTableBits * 3)
		const level2Index = (slot >>> (slotTableBits * 2)) & slotTableMask
		const level1Index = (slot >>> slotTableBits) & slotTableMask
		return this.root[rootIndex]?.[level2Index]?.[level1Index]?.[slot & slotTableMask]
	}

	set(slot: Slot, value: T | undefined): void {
		if (!Number.isInteger(slot) || slot < 0 || slot >= slotTableMaxLength) {
			throw new RangeError(`Graph slot must be between 0 and ${slotTableMaxLength - 1}`)
		}
		if (this.get(slot) === value) return
		const rootIndex = slot >>> (slotTableBits * 3)
		const level2Index = (slot >>> (slotTableBits * 2)) & slotTableMask
		const level1Index = (slot >>> slotTableBits) & slotTableMask
		const pageIndex = slot >>> slotTableBits
		let level2 = this.mutableLevel2.get(rootIndex)
		if (!level2) {
			level2 = [...(this.root[rootIndex] ?? [])]
			this.mutableLevel2.set(rootIndex, level2)
			this.root[rootIndex] = level2
		}
		const level1Path = (rootIndex << slotTableBits) | level2Index
		let level1 = this.mutableLevel1.get(level1Path)
		if (!level1) {
			level1 = [...(level2[level2Index] ?? [])]
			this.mutableLevel1.set(level1Path, level1)
			level2[level2Index] = level1
		}
		let leaf = this.mutableLeaves.get(pageIndex)
		if (!leaf) {
			leaf = [...(level1[level1Index] ?? [])]
			this.mutableLeaves.set(pageIndex, leaf)
			level1[level1Index] = leaf
		}
		leaf[slot & slotTableMask] = value
		this.changed = true
		this.highestChangedSlot = Math.max(this.highestChangedSlot, slot)
	}

	finish(length?: number): SlotTable<T> {
		const resolvedLength = length ?? Math.max(this.base.length, this.highestChangedSlot + 1)
		if (
			!Number.isInteger(resolvedLength) ||
			resolvedLength < 0 ||
			resolvedLength > slotTableMaxLength
		) {
			throw new RangeError(`Graph slot table length must be between 0 and ${slotTableMaxLength}`)
		}
		if (!this.changed && resolvedLength === this.base.length) return this.base
		return new SlotTable(this.root, resolvedLength)
	}
}

/** Append-only key interning keeps graph slot identity stable for the lifetime of one DraftGraph. */
class NodeKeySlotRegistry {
	private readonly slotByKey = new Map<NodeKey, Slot>()
	private readonly keyBySlot: NodeKey[] = []

	intern(key: NodeKey): Slot {
		const current = this.slotByKey.get(key)
		if (current !== undefined) return current
		const slot = this.keyBySlot.length
		if (slot >= slotTableMaxLength) throw new RangeError('Graph slot limit exceeded')
		this.slotByKey.set(key, slot)
		this.keyBySlot.push(key)
		return slot
	}

	lookup(key: NodeKey): Slot | undefined {
		return this.slotByKey.get(key)
	}

	keyAt(slot: Slot): NodeKey | undefined {
		return this.keyBySlot[slot]
	}
}

type TokenIndex<V> = ReadonlyMap<Token, V> | TokenIndexDelta<V>

/** One coalesced overlay keeps immutable token lookups bounded across commits. */
class TokenIndexDelta<V> {
	constructor(
		readonly base: ReadonlyMap<Token, V>,
		readonly changes: ReadonlyMap<Token, V | typeof deletedMapValue>,
	) {}

	get(token: Token): V | undefined {
		const changed = this.changes.get(token)
		return changed === deletedMapValue ? undefined : (changed ?? this.base.get(token))
	}
}

class MutableTokenIndex<V> {
	private readonly base: ReadonlyMap<Token, V>
	private readonly changes: Map<Token, V | typeof deletedMapValue>

	constructor(previous: TokenIndex<V>) {
		if (previous instanceof TokenIndexDelta) {
			this.base = previous.base
			this.changes = new Map(previous.changes)
		} else {
			this.base = previous
			this.changes = new Map()
		}
	}

	get(key: Token): V | undefined {
		const changed = this.changes.get(key)
		if (changed === deletedMapValue) return undefined
		return changed ?? this.base.get(key)
	}

	set(key: Token, value: V | undefined): void {
		if (value === undefined) return this.delete(key)
		if (this.base.get(key) === value) this.changes.delete(key)
		else this.changes.set(key, value)
	}

	delete(key: Token): void {
		if (this.base.has(key)) this.changes.set(key, deletedMapValue)
		else this.changes.delete(key)
	}

	finish(): TokenIndex<V> {
		if (this.changes.size === 0) return this.base
		const compactAt = Math.max(indexCompactionMinChanges, Math.ceil(this.base.size / 4))
		if (this.changes.size <= compactAt) return new TokenIndexDelta(this.base, this.changes)
		const compacted = new Map<Token, V>()
		for (const [key, value] of this.base) {
			if (!this.changes.has(key)) compacted.set(key, value)
		}
		for (const [key, value] of this.changes) {
			if (value !== deletedMapValue) compacted.set(key, value)
		}
		return compacted
	}
}

const cloneArray = <T>(value: readonly T[]): readonly T[] =>
	value.length === 0 ? emptyArray : [...value]

const finishArray = <T>(value: T[]): readonly T[] => (value.length === 0 ? emptyArray : value)

const mergeUniqueSlots = (first: readonly Slot[], second: readonly Slot[]): readonly Slot[] => {
	if (first.length === 0) return second
	if (second.length === 0) return first
	const out = [...first]
	for (const slot of second) if (!out.includes(slot)) out.push(slot)
	return out
}

const shallowArrayEqual = (a: readonly unknown[], b: readonly unknown[]): boolean => {
	if (a.length !== b.length) return false
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false
	}
	return true
}

const normalizeExplicitTokens = (decl: ProviderDecl<unknown>): readonly Token[] => {
	const out: Token[] = []
	const seen = new Set<Token>()
	for (const token of decl.tokens ?? []) {
		if (token === decl.key) continue
		if (seen.has(token)) continue
		seen.add(token)
		out.push(token)
	}
	return finishArray(out)
}

const normalizeDecl = <M>(decl: ProviderDecl<M>): NormalizedProviderDecl<M> => {
	const explicitTokens = normalizeExplicitTokens(decl)
	return {
		key: decl.key,
		explicitTokens,
		tokens: [decl.key, ...explicitTokens],
		deps: cloneArray(decl.deps ?? []),
		optionalDeps: cloneArray(decl.optionalDeps ?? []),
		meta: decl.meta,
		create: decl.create,
	}
}

const declEqual = (a: NormalizedProviderDecl<unknown>, b: NormalizedProviderDecl<unknown>) =>
	a.key === b.key &&
	a.meta === b.meta &&
	a.create === b.create &&
	shallowArrayEqual(a.explicitTokens, b.explicitTokens) &&
	shallowArrayEqual(a.deps, b.deps) &&
	shallowArrayEqual(a.optionalDeps, b.optionalDeps)

const createDraftState = <M>(
	base = SlotTable.empty<NormalizedProviderDecl<M>>(),
	slotLimit = base.length,
	activeCount = 0,
): DraftState<M> => ({
	base,
	changes: new Map(),
	slotLimit,
	activeCount,
})

const draftDeclarationAt = <M>(
	state: DraftState<M>,
	slot: Slot,
): NormalizedProviderDecl<M> | undefined =>
	state.changes.has(slot) ? state.changes.get(slot) : state.base.get(slot)

const setDraftDeclaration = <M>(
	state: DraftState<M>,
	slot: Slot,
	declaration: NormalizedProviderDecl<M> | undefined,
): void => {
	const current = draftDeclarationAt(state, slot)
	if (current === declaration) return
	if (current === undefined && declaration !== undefined) state.activeCount += 1
	else if (current !== undefined && declaration === undefined) state.activeCount -= 1
	if (state.base.get(slot) === declaration) state.changes.delete(slot)
	else state.changes.set(slot, declaration)
	state.slotLimit = Math.max(state.slotLimit, slot + 1)
}

const finishDraftState = <M>(state: DraftState<M>): DraftState<M> => {
	if (state.changes.size === 0) {
		return createDraftState(state.base, state.slotLimit, state.activeCount)
	}
	const builder = state.base.mutate()
	for (const [slot, declaration] of state.changes) builder.set(slot, declaration)
	return createDraftState(builder.finish(state.slotLimit), state.slotLimit, state.activeCount)
}

const activeKeysOfState = <M>(state: DraftState<M>): readonly NodeKey[] => {
	const out: NodeKey[] = []
	for (let slot = 0; slot < state.slotLimit; slot++) {
		const decl = draftDeclarationAt(state, slot)
		if (decl !== undefined) out.push(decl.key)
	}
	return finishArray(out)
}

const cloneDraftState = <M>(state: DraftState<M>): DraftState<M> => ({
	base: state.base,
	changes: new Map(state.changes),
	slotLimit: state.slotLimit,
	activeCount: state.activeCount,
})

const computeDirtySlots = <M>(base: DraftState<M>, draft: DraftState<M>): Set<Slot> => {
	const dirty = new Set<Slot>()
	const candidates = new Set([...base.changes.keys(), ...draft.changes.keys()])
	for (const slot of candidates) {
		const baseDecl = draftDeclarationAt(base, slot)
		const draftDecl = draftDeclarationAt(draft, slot)
		if (baseDecl === undefined && draftDecl === undefined) continue
		if (!baseDecl || !draftDecl || !declEqual(baseDecl, draftDecl)) dirty.add(slot)
	}
	return dirty
}

const createGraphDeclaration = <M>({
	key,
	meta,
}: NormalizedProviderDecl<M>): GraphDeclaration<M> => ({
	key,
	meta,
})

const resolveTokenSlotFromTable = (
	tokenOwnerSlots: TokenOwnerLookup,
	slotOfKey: (key: NodeKey) => Slot | undefined,
	token: Token,
): Slot | undefined => tokenOwnerSlots.get(token) ?? slotOfKey(token)

// Token consumers and resolved reverse edges both use copy-on-write lists.
// A missing entry means no consumers. Never mutate a previous snapshot's list.
type ConsumerIndex<K> = {
	get(key: K): readonly Slot[] | undefined
	set(key: K, consumers: readonly Slot[] | undefined): void
}

const addConsumer = <K>(index: ConsumerIndex<K>, key: K, slot: Slot, changed: Set<K>): void => {
	const current = index.get(key)
	if (current?.includes(slot)) return
	if (current && changed.has(key)) {
		;(current as Slot[]).push(slot)
		return
	}
	index.set(key, current ? [...current, slot] : [slot])
	changed.add(key)
}

const removeConsumer = <K>(index: ConsumerIndex<K>, key: K, slot: Slot, changed: Set<K>): void => {
	const current = index.get(key)
	if (!current) return
	const position = current.indexOf(slot)
	if (position < 0) return
	if (current.length === 1) {
		index.set(key, undefined)
		return
	}
	if (changed.has(key)) {
		;(current as Slot[]).splice(position, 1)
		return
	}
	const next = [...current]
	next.splice(position, 1)
	index.set(key, next)
	changed.add(key)
}

const addToSlotListMap = <K>(map: Map<K, Slot[]>, key: K, value: Slot): void => {
	const current = map.get(key)
	if (!current) {
		map.set(key, [value])
		return
	}
	if (!current.includes(value)) current.push(value)
}

const visitCycleSlots = (
	slot: Slot,
	depsOf: (slot: Slot) => readonly Slot[],
	exists: (slot: Slot) => boolean,
	keyOf: (slot: Slot) => NodeKey | undefined,
	color: SlotColors,
	stack: Slot[],
	stackIndex: Map<Slot, number>,
	issues: GraphBuildIssue[],
) => {
	const seen = color.get(slot) ?? 0
	if (seen === 2) return
	if (seen === 1) {
		recordCycleIssue(slot, keyOf, stack, stackIndex, issues)
		return
	}

	type Frame = { slot: Slot; deps: readonly Slot[]; next: number }
	const frames: Frame[] = []
	color.set(slot, 1)
	stackIndex.set(slot, stack.length)
	stack.push(slot)
	frames.push({ slot, deps: depsOf(slot), next: 0 })

	while (frames.length > 0) {
		const frame = frames.at(-1)!
		if (frame.next >= frame.deps.length) {
			frames.pop()
			stack.pop()
			stackIndex.delete(frame.slot)
			color.set(frame.slot, 2)
			continue
		}

		const dep = frame.deps[frame.next++]!
		if (!exists(dep)) continue
		const depColor = color.get(dep) ?? 0
		if (depColor === 2) continue
		if (depColor === 1) {
			recordCycleIssue(dep, keyOf, stack, stackIndex, issues)
			continue
		}

		color.set(dep, 1)
		stackIndex.set(dep, stack.length)
		stack.push(dep)
		frames.push({ slot: dep, deps: depsOf(dep), next: 0 })
	}
}

const recordCycleIssue = (
	slot: Slot,
	keyOf: (slot: Slot) => NodeKey | undefined,
	stack: readonly Slot[],
	stackIndex: ReadonlyMap<Slot, number>,
	issues: GraphBuildIssue[],
) => {
	const idx = stackIndex.get(slot) ?? -1
	const start = idx >= 0 ? idx : 0
	const chain: NodeKey[] = []
	for (let i = start; i < stack.length; i++) {
		const key = keyOf(stack[i]!)
		if (key !== undefined) chain.push(key)
	}
	const closing = keyOf(slot)
	if (closing !== undefined) chain.push(closing)
	if (chain.length > 0) issues.push({ kind: 'circular_dependency', chain })
}

const compileActivator = (create: ProviderFactory, deps: readonly Slot[]): Activator => {
	switch (deps.length) {
		case 0:
			return () => create()
		case 1:
			return (runtime) => create(runtime.ensureBySlot(deps[0]!))
		case 2:
			return (runtime) => create(runtime.ensureBySlot(deps[0]!), runtime.ensureBySlot(deps[1]!))
		case 3:
			return (runtime) =>
				create(
					runtime.ensureBySlot(deps[0]!),
					runtime.ensureBySlot(deps[1]!),
					runtime.ensureBySlot(deps[2]!),
				)
		default:
			return (runtime) => {
				const args = Array<unknown>(deps.length)
				for (let i = 0; i < deps.length; i++) args[i] = runtime.ensureBySlot(deps[i]!)
				return create(...args)
			}
	}
}

let readSnapshotTables: <M>(snapshot: GraphSnapshot<M>) => GraphSnapshotTables<M>
let readSnapshotIndexes: (snapshot: GraphSnapshot<any>) => GraphSnapshotIndexes

function getGraphSnapshotInternals<M>(snapshot: GraphSnapshot<M>): {
	tables: GraphSnapshotTables<M>
	indexes: GraphSnapshotIndexes
} {
	return {
		tables: readSnapshotTables(snapshot),
		indexes: readSnapshotIndexes(snapshot),
	}
}

type GraphSnapshotTables<M> = Readonly<{
	declarations: SlotTable<GraphDeclaration<M>>
	creates: SlotTable<ProviderFactory>
	deps: SlotTable<readonly Slot[]>
	dependents: SlotTable<readonly Slot[]>
	optionalDeps: SlotTable<readonly Slot[]>
	optionalDependents: SlotTable<readonly Slot[]>
}>

type GraphSnapshotIndexes = Readonly<{
	tokenConsumers: TokenIndex<readonly Slot[]>
	optionalTokenConsumers: TokenIndex<readonly Slot[]>
}>

export class GraphSnapshot<M = unknown> {
	public readonly revision: number
	private readonly activeNodeCount: number
	private readonly keySlots: NodeKeySlotRegistry
	private readonly slotLimit: number
	private readonly tables: GraphSnapshotTables<M>
	private readonly tokenOwnerSlotMap: TokenIndex<Slot>
	private readonly tokenConsumerSlotsMap: TokenIndex<readonly Slot[]>
	private readonly optionalTokenConsumerSlotsMap: TokenIndex<readonly Slot[]>
	private readonly activatorsBySlot: Array<Activator | undefined> = []
	private readonly depsKeysCache: Array<readonly NodeKey[] | undefined> = []

	public constructor(args: {
		revision: number
		activeCount: number
		keySlots: NodeKeySlotRegistry
		slotCount: number
		declarationsBySlot: SlotTable<GraphDeclaration<M>>
		createsBySlot: SlotTable<ProviderFactory>
		depsBySlot: SlotTable<readonly Slot[]>
		dependentsBySlot: SlotTable<readonly Slot[]>
		optionalDepsBySlot: SlotTable<readonly Slot[]>
		optionalDependentsBySlot: SlotTable<readonly Slot[]>
		tokenOwnerSlots: TokenIndex<Slot>
		tokenConsumerSlots: TokenIndex<readonly Slot[]>
		optionalTokenConsumerSlots: TokenIndex<readonly Slot[]>
	}) {
		this.revision = args.revision
		this.activeNodeCount = args.activeCount
		this.keySlots = args.keySlots
		this.slotLimit = args.slotCount
		this.tables = Object.freeze({
			declarations: args.declarationsBySlot,
			creates: args.createsBySlot,
			deps: args.depsBySlot,
			dependents: args.dependentsBySlot,
			optionalDeps: args.optionalDepsBySlot,
			optionalDependents: args.optionalDependentsBySlot,
		})
		this.tokenOwnerSlotMap = args.tokenOwnerSlots
		this.tokenConsumerSlotsMap = args.tokenConsumerSlots
		this.optionalTokenConsumerSlotsMap = args.optionalTokenConsumerSlots
	}

	static {
		readSnapshotTables = (snapshot) => snapshot.tables
		readSnapshotIndexes = (snapshot) => ({
			tokenConsumers: snapshot.tokenConsumerSlotsMap,
			optionalTokenConsumers: snapshot.optionalTokenConsumerSlotsMap,
		})
	}

	public static empty<M = unknown>(
		keySlots: NodeKeySlotRegistry = new NodeKeySlotRegistry(),
	): GraphSnapshot<M> {
		return new GraphSnapshot<M>({
			revision: 0,
			activeCount: 0,
			keySlots,
			slotCount: 0,
			declarationsBySlot: SlotTable.empty(),
			createsBySlot: SlotTable.empty(),
			depsBySlot: SlotTable.empty(),
			dependentsBySlot: SlotTable.empty(),
			optionalDepsBySlot: SlotTable.empty(),
			optionalDependentsBySlot: SlotTable.empty(),
			tokenOwnerSlots: new Map(),
			tokenConsumerSlots: new Map(),
			optionalTokenConsumerSlots: new Map(),
		})
	}

	public resolve(token: Token): NodeKey | undefined {
		const slot = this.resolveSlot(token)
		return slot === undefined ? undefined : this.keyOf(slot)
	}

	public resolveSlot(token: Token): Slot | undefined {
		return this.tokenOwnerSlotMap.get(token) ?? this.slotOf(token)
	}

	public has(nodeKey: NodeKey): boolean {
		return this.slotOf(nodeKey) !== undefined
	}

	public declaration(nodeKey: NodeKey): GraphDeclaration<M> | undefined {
		const slot = this.slotOf(nodeKey)
		return slot === undefined ? undefined : this.tables.declarations.get(slot)
	}

	public depsOf(nodeKey: NodeKey): readonly NodeKey[] {
		const slot = this.slotOf(nodeKey)
		return slot === undefined ? emptyArray : this.depsOfSlot(slot)
	}

	public *keys(): IterableIterator<NodeKey> {
		for (let slot = 0; slot < this.slotLimit; slot++) {
			const key = this.keySlots.keyAt(slot)
			if (key !== undefined && this.tables.declarations.get(slot) !== undefined) yield key
		}
	}

	public slotOf(nodeKey: NodeKey): Slot | undefined {
		const slot = this.keySlots.lookup(nodeKey)
		if (slot === undefined || slot >= this.slotLimit) return undefined
		return this.tables.declarations.get(slot)?.key === nodeKey ? slot : undefined
	}

	public keyOf(slot: Slot): NodeKey | undefined {
		if (slot < 0 || slot >= this.slotLimit || !this.tables.declarations.get(slot)) return undefined
		return this.keySlots.keyAt(slot)
	}

	public slotCount(): number {
		return this.slotLimit
	}

	public activeCount(): number {
		return this.activeNodeCount
	}

	public declarationAtSlot(slot: Slot): GraphDeclaration<M> | undefined {
		return this.tables.declarations.get(slot)
	}

	public depSlotsOf(slot: Slot): readonly Slot[] {
		return this.tables.deps.get(slot) ?? emptyArray
	}

	public dependentSlotsOf(slot: Slot): readonly Slot[] {
		return this.tables.dependents.get(slot) ?? emptyArray
	}

	public optionalDepSlotsOf(slot: Slot): readonly Slot[] {
		return this.tables.optionalDeps.get(slot) ?? emptyArray
	}

	public optionalDependentSlotsOf(slot: Slot): readonly Slot[] {
		return this.tables.optionalDependents.get(slot) ?? emptyArray
	}

	public orderDepSlotsOf(slot: Slot): readonly Slot[] {
		return mergeUniqueSlots(this.depSlotsOf(slot), this.optionalDepSlotsOf(slot))
	}

	public orderDependentSlotsOf(slot: Slot): readonly Slot[] {
		return mergeUniqueSlots(this.dependentSlotsOf(slot), this.optionalDependentSlotsOf(slot))
	}

	public tokenConsumerSlotsOf(token: Token): readonly Slot[] {
		return this.tokenConsumerSlotsMap.get(token) ?? emptyArray
	}

	public optionalTokenConsumerSlotsOf(token: Token): readonly Slot[] {
		return this.optionalTokenConsumerSlotsMap.get(token) ?? emptyArray
	}

	public tokenOwnerSlots(): TokenIndex<Slot> {
		return this.tokenOwnerSlotMap
	}

	private depsOfSlot(slot: Slot): readonly NodeKey[] {
		const cached = this.depsKeysCache[slot]
		if (cached) return cached
		const mapped = this.mapSlotsToKeys(this.tables.deps.get(slot) ?? emptyArray)
		this.depsKeysCache[slot] = mapped
		return mapped
	}

	public activatorAtSlot(slot: Slot): Activator {
		const cached = this.activatorsBySlot[slot]
		if (cached) return cached
		const create = this.tables.creates.get(slot)
		if (!create) throw new Error('Unknown node key')
		const activator = compileActivator(create, this.tables.deps.get(slot) ?? emptyArray)
		this.activatorsBySlot[slot] = activator
		return activator
	}

	private mapSlotsToKeys(slots: readonly Slot[]): readonly NodeKey[] {
		if (slots.length === 0) return emptyArray as readonly NodeKey[]
		const out: NodeKey[] = []
		for (let i = 0; i < slots.length; i++) {
			const key = this.keyOf(slots[i]!)
			if (key !== undefined) out.push(key)
		}
		return out.length === 0 ? emptyArray : out
	}
}

export class Runtime<M = unknown> {
	private readonly resolving = new Set<Slot>()

	public constructor(
		public readonly graph: GraphSnapshot<M>,
		private readonly instances: Map<NodeKey, unknown>,
	) {}

	public peekByKey<T>(nodeKey: NodeKey): T | undefined {
		return this.instances.get(nodeKey) as T | undefined
	}

	public ensureBySlot<T>(slot: Slot): T {
		const declaration = this.graph.declarationAtSlot(slot)
		if (!declaration) throw new Error('Unknown node key')
		const nodeKey = declaration.key
		const cached = this.instances.get(nodeKey)
		if (cached !== undefined || this.instances.has(nodeKey)) return cached as T
		if (this.resolving.has(slot)) throw new Error('Unexpected runtime cycle')
		this.resolving.add(slot)
		try {
			const value = this.graph.activatorAtSlot(slot)(this) as T
			this.instances.set(nodeKey, value)
			return value
		} finally {
			this.resolving.delete(slot)
		}
	}

	public ensureByKey<T>(nodeKey: NodeKey): T {
		const slot = this.graph.slotOf(nodeKey)
		if (slot === undefined) throw new Error('Unknown node key')
		return this.ensureBySlot(slot)
	}

	delete(node: NodeKey): void {
		this.instances.delete(node)
	}

	deleteMany(nodes: Iterable<NodeKey>): void {
		for (const node of nodes) this.instances.delete(node)
	}
}

const buildFullSnapshot = <M>(
	state: DraftState<M>,
	keySlots: NodeKeySlotRegistry,
	revision: number,
): Result<GraphSnapshot<M>, GraphBuildError> => {
	const issues: GraphBuildIssue[] = []
	const declarationsBySlot: Array<GraphDeclaration<M> | undefined> = []
	const createsBySlot: Array<ProviderFactory | undefined> = []
	const slotOfKey = (key: NodeKey): Slot | undefined => {
		const slot = keySlots.lookup(key)
		return slot !== undefined && draftDeclarationAt(state, slot)?.key === key ? slot : undefined
	}
	for (let slot = 0; slot < state.slotLimit; slot++) {
		const decl = draftDeclarationAt(state, slot)
		if (!decl) continue
		declarationsBySlot[slot] = createGraphDeclaration(decl)
		createsBySlot[slot] = decl.create
	}

	const tokenOwnerSlots = new Map<Token, Slot>()
	for (let slot = 0; slot < state.slotLimit; slot++) {
		const decl = draftDeclarationAt(state, slot)
		if (!decl) continue
		for (const token of decl.explicitTokens) {
			const ownerSlot = resolveTokenSlotFromTable(tokenOwnerSlots, slotOfKey, token)
			if (ownerSlot === undefined || ownerSlot === slot) tokenOwnerSlots.set(token, slot)
			else {
				const ownerKey = keySlots.keyAt(ownerSlot)
				if (ownerKey !== undefined) {
					issues.push({
						kind: 'token_conflict',
						token,
						owners: cloneArray([ownerKey, decl.key]),
					})
				}
			}
		}
	}

	const depsBySlot: Array<readonly Slot[] | undefined> = Array(state.slotLimit)
	const dependentsBySlot: Array<readonly Slot[] | undefined> = Array(state.slotLimit)
	const optionalDepsBySlot: Array<readonly Slot[] | undefined> = Array(state.slotLimit)
	const optionalDependentsBySlot: Array<readonly Slot[] | undefined> = Array(state.slotLimit)
	const tokenConsumerSlots = new Map<Token, Slot[]>()
	const optionalTokenConsumerSlots = new Map<Token, Slot[]>()

	for (let slot = 0; slot < state.slotLimit; slot++) {
		const decl = draftDeclarationAt(state, slot)
		if (!decl) continue
		const resolvedDeps: Slot[] = []
		for (const depToken of decl.deps) {
			addToSlotListMap(tokenConsumerSlots, depToken, slot)
			const depSlot = resolveTokenSlotFromTable(tokenOwnerSlots, slotOfKey, depToken)
			if (depSlot === undefined) {
				issues.push({ kind: 'missing_dependency', nodeKey: decl.key, token: depToken })
				continue
			}
			resolvedDeps.push(depSlot)
			const dependents = dependentsBySlot[depSlot]
			if (dependents) {
				const next = dependents as Slot[]
				if (!next.includes(slot)) next.push(slot)
			} else dependentsBySlot[depSlot] = [slot]
		}
		depsBySlot[slot] = finishArray(resolvedDeps)
		const resolvedOptionalDeps: Slot[] = []
		for (const depToken of decl.optionalDeps) {
			addToSlotListMap(optionalTokenConsumerSlots, depToken, slot)
			const depSlot = resolveTokenSlotFromTable(tokenOwnerSlots, slotOfKey, depToken)
			if (depSlot === undefined) continue
			if (!resolvedOptionalDeps.includes(depSlot)) resolvedOptionalDeps.push(depSlot)
			const dependents = optionalDependentsBySlot[depSlot]
			if (dependents) {
				const next = dependents as Slot[]
				if (!next.includes(slot)) next.push(slot)
			} else optionalDependentsBySlot[depSlot] = [slot]
		}
		optionalDepsBySlot[slot] = finishArray(resolvedOptionalDeps)
	}

	if (issues.length === 0) {
		const color = new SlotColors()
		const stack: Slot[] = []
		const stackIndex = new Map<Slot, number>()
		for (let slot = 0; slot < state.slotLimit; slot++) {
			if (!declarationsBySlot[slot] || color.has(slot)) continue
			visitCycleSlots(
				slot,
				(current) =>
					mergeUniqueSlots(
						depsBySlot[current] ?? emptyArray,
						optionalDepsBySlot[current] ?? emptyArray,
					),
				(current) => declarationsBySlot[current] !== undefined,
				(current) => keySlots.keyAt(current),
				color,
				stack,
				stackIndex,
				issues,
			)
		}
	}

	if (issues.length > 0) return createErr(new GraphBuildError(issues))

	return createOk(
		new GraphSnapshot<M>({
			revision,
			activeCount: state.activeCount,
			keySlots,
			slotCount: state.slotLimit,
			declarationsBySlot: SlotTable.fromArray(declarationsBySlot),
			createsBySlot: SlotTable.fromArray(createsBySlot),
			depsBySlot: SlotTable.fromArray(depsBySlot),
			dependentsBySlot: SlotTable.fromArray(dependentsBySlot),
			optionalDepsBySlot: SlotTable.fromArray(optionalDepsBySlot),
			optionalDependentsBySlot: SlotTable.fromArray(optionalDependentsBySlot),
			tokenOwnerSlots,
			tokenConsumerSlots,
			optionalTokenConsumerSlots,
		}),
	)
}

const updateTokenOwnersForDirtySlots = <M>(args: {
	prevState: DraftState<M>
	nextState: DraftState<M>
	dirty: ReadonlySet<Slot>
	tokenOwnerSlots: MutableTokenIndex<Slot>
	touchedTokens: Set<Token>
	slotOfKey: (key: NodeKey) => Slot | undefined
	keyOfSlot: (slot: Slot) => NodeKey | undefined
	issues: GraphBuildIssue[]
}): void => {
	const {
		prevState,
		nextState,
		dirty,
		tokenOwnerSlots,
		touchedTokens,
		slotOfKey,
		keyOfSlot,
		issues,
	} = args

	for (const slot of dirty) {
		const before = draftDeclarationAt(prevState, slot)
		if (!before) continue
		for (const token of before.tokens) touchedTokens.add(token)
		for (const token of before.explicitTokens) {
			const ownerSlot = tokenOwnerSlots.get(token)
			if (ownerSlot !== undefined && ownerSlot === slot) tokenOwnerSlots.delete(token)
		}
	}

	for (const slot of dirty) {
		const after = draftDeclarationAt(nextState, slot)
		if (!after) continue
		for (const token of after.tokens) touchedTokens.add(token)
		const selfOwner = tokenOwnerSlots.get(after.key)
		if (selfOwner !== undefined && selfOwner !== slot) {
			const ownerKey = keyOfSlot(selfOwner)
			if (ownerKey !== undefined) {
				issues.push({
					kind: 'token_conflict',
					token: after.key,
					owners: cloneArray([ownerKey, after.key]),
				})
			}
		}
		for (const token of after.explicitTokens) {
			const ownerSlot = resolveTokenSlotFromTable(tokenOwnerSlots, slotOfKey, token)
			if (ownerSlot === undefined || ownerSlot === slot) tokenOwnerSlots.set(token, slot)
			else {
				const ownerKey = keyOfSlot(ownerSlot)
				if (ownerKey !== undefined) {
					issues.push({
						kind: 'token_conflict',
						token,
						owners: cloneArray([ownerKey, after.key]),
					})
				}
			}
		}
	}
}

const canReuseTokenOwnerSlots = <M>(
	prevState: DraftState<M>,
	nextState: DraftState<M>,
	dirty: ReadonlySet<Slot>,
): boolean => {
	for (const slot of dirty) {
		const before = draftDeclarationAt(prevState, slot)
		const after = draftDeclarationAt(nextState, slot)
		if (
			!before ||
			!after ||
			before.key !== after.key ||
			!shallowArrayEqual(before.explicitTokens, after.explicitTokens)
		) {
			return false
		}
	}
	return true
}

const collectGraphDelta = <M>(
	prevState: DraftState<M>,
	nextState: DraftState<M>,
	dirtySlots: ReadonlySet<Slot>,
	affectedSlots: ReadonlySet<Slot>,
): GraphDelta => {
	const removed: NodeKey[] = []
	const added: NodeKey[] = []
	const replaced: NodeKey[] = []
	// Slot identity is append-only. Changing token ownership never pairs unrelated keys.
	for (const slot of dirtySlots) {
		const before = draftDeclarationAt(prevState, slot)
		const after = draftDeclarationAt(nextState, slot)
		if (before && !after) removed.push(before.key)
		else if (!before && after) added.push(after.key)
		else if (before && after && !declEqual(before, after)) replaced.push(after.key)
	}

	const affected: NodeKey[] = []
	for (const slot of affectedSlots) {
		const declaration = draftDeclarationAt(nextState, slot) ?? draftDeclarationAt(prevState, slot)
		if (declaration) affected.push(declaration.key)
	}
	return { added, removed, replaced, affected }
}

const buildIncrementalSnapshot = <M>(
	prev: GraphSnapshot<M>,
	prevState: DraftState<M>,
	nextState: DraftState<M>,
	keySlots: NodeKeySlotRegistry,
	dirty: ReadonlySet<Slot>,
	revision: number,
): Result<{ graph: GraphSnapshot<M>; delta: GraphDelta }, GraphBuildError> => {
	const issues: GraphBuildIssue[] = []
	const slotOfKey = (key: NodeKey): Slot | undefined => {
		const slot = keySlots.lookup(key)
		return slot !== undefined && draftDeclarationAt(nextState, slot)?.key === key ? slot : undefined
	}
	const keyOfSlot = (slot: Slot): NodeKey | undefined =>
		draftDeclarationAt(nextState, slot) ? keySlots.keyAt(slot) : undefined

	const touchedTokens = new Set<Token>()
	const reuseTokenOwnerSlots = canReuseTokenOwnerSlots(prevState, nextState, dirty)
	let tokenOwnerSlots: TokenIndex<Slot>
	if (reuseTokenOwnerSlots) {
		tokenOwnerSlots = prev.tokenOwnerSlots()
	} else {
		const mutableTokenOwnerSlots = new MutableTokenIndex(prev.tokenOwnerSlots())
		updateTokenOwnersForDirtySlots({
			prevState,
			nextState,
			dirty,
			tokenOwnerSlots: mutableTokenOwnerSlots,
			touchedTokens,
			slotOfKey,
			keyOfSlot,
			issues,
		})
		tokenOwnerSlots = mutableTokenOwnerSlots.finish()
	}

	// Only a changed declaration or a changed token owner can alter a node's inputs.
	// PluginService separately walks the live downstream chain when a generation stops.
	const affectedSlots = new Set(dirty)
	for (const token of touchedTokens) {
		if (prev.resolveSlot(token) === resolveTokenSlotFromTable(tokenOwnerSlots, slotOfKey, token)) {
			continue
		}
		for (const slot of prev.tokenConsumerSlotsOf(token)) affectedSlots.add(slot)
		for (const slot of prev.optionalTokenConsumerSlotsOf(token)) affectedSlots.add(slot)
	}

	const { tables: previousTables, indexes: previousIndexes } = getGraphSnapshotInternals(prev)
	const declarationsBySlot = previousTables.declarations.mutate()
	const createsBySlot = previousTables.creates.mutate()
	const depsBySlot = previousTables.deps.mutate()
	const dependentsBySlot = previousTables.dependents.mutate()
	const optionalDepsBySlot = previousTables.optionalDeps.mutate()
	const optionalDependentsBySlot = previousTables.optionalDependents.mutate()
	let tokenConsumerSlots: MutableTokenIndex<readonly Slot[]> | undefined
	let optionalTokenConsumerSlots: MutableTokenIndex<readonly Slot[]> | undefined
	const changedDependents = new Set<Slot>()
	const changedOptionalDependents = new Set<Slot>()
	const changedTokenConsumers = new Set<Token>()
	const changedOptionalTokenConsumers = new Set<Token>()
	const ensureTokenConsumerSlotsMutable = () => {
		return (tokenConsumerSlots ??= new MutableTokenIndex(previousIndexes.tokenConsumers))
	}
	const ensureOptionalTokenConsumerSlotsMutable = () => {
		return (optionalTokenConsumerSlots ??= new MutableTokenIndex(
			previousIndexes.optionalTokenConsumers,
		))
	}

	for (const slot of affectedSlots) {
		const before = draftDeclarationAt(prevState, slot)
		const after = draftDeclarationAt(nextState, slot)
		const depsChanged = !before || !after || !shallowArrayEqual(before.deps, after.deps)
		const optionalDepsChanged =
			!before || !after || !shallowArrayEqual(before.optionalDeps, after.optionalDeps)
		if (before && depsChanged) {
			for (const token of before.deps) {
				removeConsumer(ensureTokenConsumerSlotsMutable(), token, slot, changedTokenConsumers)
			}
		}
		if (before && optionalDepsChanged) {
			for (const token of before.optionalDeps) {
				removeConsumer(
					ensureOptionalTokenConsumerSlotsMutable(),
					token,
					slot,
					changedOptionalTokenConsumers,
				)
			}
		}

		if (dirty.has(slot)) {
			declarationsBySlot.set(slot, after && createGraphDeclaration(after))
			createsBySlot.set(slot, after?.create)
		}

		const resolved: Slot[] = []
		for (const token of after?.deps ?? emptyArray) {
			if (depsChanged)
				addConsumer(ensureTokenConsumerSlotsMutable(), token, slot, changedTokenConsumers)
			const provider = resolveTokenSlotFromTable(tokenOwnerSlots, slotOfKey, token)
			if (provider === undefined) {
				issues.push({ kind: 'missing_dependency', nodeKey: after!.key, token })
			} else resolved.push(provider)
		}
		const previous = prev.depSlotsOf(slot)
		if (!shallowArrayEqual(previous, resolved)) {
			for (const provider of previous)
				removeConsumer(dependentsBySlot, provider, slot, changedDependents)
			for (const provider of resolved)
				addConsumer(dependentsBySlot, provider, slot, changedDependents)
			depsBySlot.set(slot, resolved.length > 0 ? resolved : undefined)
		}

		const optional: Slot[] = []
		for (const token of after?.optionalDeps ?? emptyArray) {
			if (optionalDepsChanged)
				addConsumer(
					ensureOptionalTokenConsumerSlotsMutable(),
					token,
					slot,
					changedOptionalTokenConsumers,
				)
			const provider = resolveTokenSlotFromTable(tokenOwnerSlots, slotOfKey, token)
			if (provider !== undefined && !optional.includes(provider)) optional.push(provider)
		}
		const previousOptional = prev.optionalDepSlotsOf(slot)
		if (!shallowArrayEqual(previousOptional, optional)) {
			for (const provider of previousOptional)
				removeConsumer(optionalDependentsBySlot, provider, slot, changedOptionalDependents)
			for (const provider of optional)
				addConsumer(optionalDependentsBySlot, provider, slot, changedOptionalDependents)
			optionalDepsBySlot.set(slot, optional.length > 0 ? optional : undefined)
		}
	}

	if (issues.length === 0) {
		const color = new SlotColors()
		const stack: Slot[] = []
		const stackIndex = new Map<Slot, number>()
		for (const slot of affectedSlots) {
			if (declarationsBySlot.get(slot) === undefined || color.has(slot)) continue
			visitCycleSlots(
				slot,
				(current) =>
					mergeUniqueSlots(
						depsBySlot.get(current) ?? emptyArray,
						optionalDepsBySlot.get(current) ?? emptyArray,
					),
				(current) => declarationsBySlot.get(current) !== undefined,
				(current) => keyOfSlot(current),
				color,
				stack,
				stackIndex,
				issues,
			)
		}
	}

	if (issues.length > 0) return createErr(new GraphBuildError(issues))

	return createOk({
		graph: new GraphSnapshot<M>({
			revision,
			activeCount: nextState.activeCount,
			keySlots,
			slotCount: nextState.slotLimit,
			declarationsBySlot: declarationsBySlot.finish(nextState.slotLimit),
			createsBySlot: createsBySlot.finish(nextState.slotLimit),
			depsBySlot: depsBySlot.finish(nextState.slotLimit),
			dependentsBySlot: dependentsBySlot.finish(nextState.slotLimit),
			optionalDepsBySlot: optionalDepsBySlot.finish(),
			optionalDependentsBySlot: optionalDependentsBySlot.finish(),
			tokenOwnerSlots,
			tokenConsumerSlots: tokenConsumerSlots?.finish() ?? previousIndexes.tokenConsumers,
			optionalTokenConsumerSlots:
				optionalTokenConsumerSlots?.finish() ?? previousIndexes.optionalTokenConsumers,
		}),
		delta: collectGraphDelta(prevState, nextState, dirty, affectedSlots),
	})
}

export class DraftGraph<M = unknown> {
	private readonly keySlots = new NodeKeySlotRegistry()
	private committedState = createDraftState<M>()
	private draftState = createDraftState<M>()
	private readonly sealedDraftStates = new WeakSet<DraftState<M>>()
	private dirty = new Set<Slot>()
	private mutationVersion = 0
	private previewCache?: PreviewCache<M>
	private committedGraph = GraphSnapshot.empty<M>(this.keySlots)
	public readonly instances: Map<NodeKey, unknown> = new Map()

	public get graph(): GraphSnapshot<M> {
		return this.committedGraph
	}

	public hasPendingChanges(): boolean {
		return this.dirty.size > 0
	}

	/** Called with a materialized node. Follow only required edges in the current draft. */
	public collectCascadeTargets(node: NodeKey): Set<NodeKey> {
		const graph = this.committedGraph
		const slots = new Set<Slot>()
		const affected = new Set<NodeKey>()
		const root = this.keySlots.lookup(node)
		if (root === undefined || !draftDeclarationAt(this.draftState, root)) return affected
		slots.add(root)
		if (this.dirty.size === 0) {
			for (const slot of slots) {
				affected.add(graph.keyOf(slot)!)
				for (const dependent of graph.dependentSlotsOf(slot)) slots.add(dependent)
			}
			return affected
		}

		// A staged consumer can have changed providers. Its current deps supersede all old edges.
		const staged = new Map<Token, Slot[]>()
		for (const slot of this.dirty) {
			const declaration = draftDeclarationAt(this.draftState, slot)
			if (!declaration) continue
			for (const token of declaration.deps) addToSlotListMap(staged, token, slot)
		}
		for (const slot of slots) {
			const declaration = draftDeclarationAt(this.draftState, slot)!
			affected.add(declaration.key)
			for (const token of declaration.tokens) {
				for (const consumer of graph.tokenConsumerSlotsOf(token)) {
					if (!this.dirty.has(consumer)) slots.add(consumer)
				}
				for (const consumer of staged.get(token) ?? emptyArray) slots.add(consumer)
			}
		}
		return affected
	}

	private ensureMutableDraftState() {
		if (this.draftState !== this.committedState && !this.sealedDraftStates.has(this.draftState)) {
			return
		}
		this.draftState = cloneDraftState(this.draftState)
	}

	public put(decl: ProviderDecl<M>): void {
		const normalized = normalizeDecl(decl)
		const slot = this.keySlots.intern(normalized.key)
		const current = draftDeclarationAt(this.draftState, slot)
		if (current && declEqual(current, normalized)) return
		this.setDeclaration(slot, normalized)
	}

	public remove(nodeKey: NodeKey): void {
		const slot = this.keySlots.lookup(nodeKey)
		if (slot === undefined || !draftDeclarationAt(this.draftState, slot)) return
		this.setDeclaration(slot, undefined)
	}

	private setDeclaration(slot: Slot, declaration: NormalizedProviderDecl<M> | undefined): void {
		this.ensureMutableDraftState()
		this.previewCache = undefined
		setDraftDeclaration(this.draftState, slot, declaration)
		this.dirty.add(slot)
		this.mutationVersion += 1
	}

	public reset(): void {
		this.previewCache = undefined
		this.draftState = this.committedState
		this.dirty.clear()
		this.mutationVersion += 1
	}

	private createBuildArtifact(
		graph: GraphSnapshot<M>,
		delta: GraphDelta,
		commit: GraphBuild<M>['commit'],
	): GraphBuild<M> {
		const instances = this.instances
		let runtime: Runtime<M> | undefined
		return {
			graph,
			delta,
			get runtime() {
				runtime ??= new Runtime(graph, instances)
				return runtime
			},
			commit,
		}
	}

	private emptyDelta(): GraphDelta {
		return {
			added: cloneArray([]),
			removed: cloneArray([]),
			replaced: cloneArray([]),
			affected: cloneArray([]),
		}
	}

	private dirtySlotsForBuild(builtState: DraftState<M>): Set<Slot> {
		return builtState === this.committedState ? new Set() : new Set(this.dirty)
	}

	private buildSnapshotFromState(
		builtState: DraftState<M>,
		dirty: ReadonlySet<Slot>,
	): Result<{ graph: GraphSnapshot<M>; delta: GraphDelta }, GraphBuildError> {
		if (this.committedGraph.revision === 0) {
			const nextGraphResult = buildFullSnapshot(
				builtState,
				this.keySlots,
				this.committedGraph.revision + 1,
			)
			if (nextGraphResult.ok === false) return createErr(nextGraphResult.err)
			const active = activeKeysOfState(builtState)
			return createOk({
				graph: nextGraphResult.val,
				delta: {
					added: active,
					removed: cloneArray([]),
					replaced: cloneArray([]),
					affected: active,
				},
			})
		}

		return buildIncrementalSnapshot(
			this.committedGraph,
			this.committedState,
			builtState,
			this.keySlots,
			dirty,
			this.committedGraph.revision + 1,
		)
	}

	private commitBuiltState(
		builtState: DraftState<M>,
		nextGraph: GraphSnapshot<M>,
		delta: GraphDelta,
		builtAtVersion: number,
		replacements: readonly NodeKey[] = delta.replaced,
	): GraphSnapshot<M> {
		this.previewCache = undefined
		for (const key of delta.removed) this.instances.delete(key)
		for (const key of replacements) this.instances.delete(key)
		this.committedGraph = nextGraph
		this.committedState = finishDraftState(builtState)
		if (builtAtVersion === this.mutationVersion) {
			this.draftState = this.committedState
			this.dirty.clear()
		} else {
			// Both drafts still carry their edits relative to the same base. Finishing a draft
			// folds those edits into its table, losing keys later reverted to that base.
			this.dirty = computeDirtySlots(builtState, this.draftState)
		}
		return nextGraph
	}

	public preview(): Result<{ graph: GraphSnapshot<M>; delta: GraphDelta }, GraphBuildError> {
		if (this.dirty.size === 0) {
			return createOk({ graph: this.committedGraph, delta: this.emptyDelta() })
		}

		const builtAtVersion = this.mutationVersion
		const builtState = this.draftState
		const cached = this.previewCache
		if (cached && cached.builtAtVersion === builtAtVersion && cached.builtState === builtState) {
			return cached.result
		}

		const dirty = this.dirtySlotsForBuild(builtState)
		const result = this.buildSnapshotFromState(builtState, dirty)
		if (result.ok) this.sealedDraftStates.add(builtState)
		this.previewCache = { builtAtVersion, builtState, result }
		return result
	}

	public build(): Result<GraphBuild<M>, GraphBuildError> {
		const builtAtVersion = this.mutationVersion
		if (this.dirty.size === 0) {
			const graph = this.committedGraph
			return createOk(
				this.createBuildArtifact(graph, this.emptyDelta(), () => {
					if (builtAtVersion === this.mutationVersion) this.dirty.clear()
					return this.committedGraph
				}),
			)
		}

		const builtState = this.draftState
		const built = this.preview()
		if (built.ok === false) return createErr(built.err)
		return createOk(
			this.createBuildArtifact(built.val.graph, built.val.delta, (replacements) =>
				this.commitBuiltState(
					builtState,
					built.val.graph,
					built.val.delta,
					builtAtVersion,
					replacements,
				),
			),
		)
	}
}
