export type NodeKey = string | symbol | object
export type Token = NodeKey
export type Slot = number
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

function readSlot<T>(root: SlotTableRoot<T>, slot: Slot): T | undefined {
	if (!Number.isInteger(slot) || slot < 0 || slot >= slotTableMaxLength) return undefined
	const page = slot >>> slotTableBits
	return root[page >>> (slotTableBits * 2)]?.[(page >>> slotTableBits) & slotTableMask]?.[
		page & slotTableMask
	]?.[slot & slotTableMask]
}

/** Immutable four-level radix table. Each edit copies only the paths it touches. */
export class SlotTable<T> {
	constructor(
		private readonly root: SlotTableRoot<T> = [],
		readonly length: number = 0,
	) {}

	get(slot: Slot): T | undefined {
		return readSlot(this.root, slot)
	}

	mutate(): SlotTableBuilder<T> {
		return new SlotTableBuilder(this, this.root)
	}
}

class SlotTableBuilder<T> {
	private root: SlotTableRoot<T>
	private length: number

	constructor(
		private readonly base: SlotTable<T>,
		private readonly original: SlotTableRoot<T>,
	) {
		this.root = original
		this.length = base.length
	}

	get(slot: Slot): T | undefined {
		return readSlot(this.root, slot)
	}

	set(slot: Slot, value: T | undefined): void {
		if (this.get(slot) === value) return
		// Reference equality with the base distinguishes untouched pages from private copies.
		if (this.root === this.original) this.root = this.original.slice()
		const page = slot >>> slotTableBits
		const i = page >>> (slotTableBits * 2)
		const j = (page >>> slotTableBits) & slotTableMask
		const k = page & slotTableMask
		const original = this.original[i]
		let level2 = this.root[i]
		if (!level2 || level2 === original) level2 = this.root[i] = level2?.slice() ?? []
		let level1 = level2[j]
		if (!level1 || level1 === original?.[j]) level1 = level2[j] = level1?.slice() ?? []
		let leaf = level1[k]
		if (!leaf || leaf === original?.[j]?.[k]) leaf = level1[k] = leaf?.slice() ?? []
		leaf[slot & slotTableMask] = value
		this.length = Math.max(this.length, slot + 1)
	}

	finish(): SlotTable<T> {
		return this.root === this.original ? this.base : new SlotTable(this.root, this.length)
	}
}

/** Keys stay interned after withdrawal. Only the declarations in a snapshot determine membership. */
export class NodeKeySlotRegistry {
	private readonly slots = new Map<NodeKey, Slot>()

	intern(key: NodeKey): Slot {
		const current = this.slots.get(key)
		if (current !== undefined) return current
		const slot = this.slots.size
		if (slot >= slotTableMaxLength) throw new RangeError('Graph slot limit exceeded')
		this.slots.set(key, slot)
		return slot
	}

	lookup(key: NodeKey): Slot | undefined {
		return this.slots.get(key)
	}
}

export type TokenIndex<V> = ReadonlyMap<Token, V> | TokenIndexDelta<V>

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

export class MutableTokenIndex<V> {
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
		// Tombstones are only inserted when base owns a key, so an empty base leaves changes clean.
		if (this.base.size === 0) return this.changes as ReadonlyMap<Token, V>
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
