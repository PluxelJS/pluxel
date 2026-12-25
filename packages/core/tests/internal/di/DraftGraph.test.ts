import { expect, it } from 'vitest'
import { DraftGraph } from '../../../src/internal/di'

function build(draft: DraftGraph) {
	const built = draft.build()
	if (built.ok === false) throw built.err
	return built.val
}

const create = () => ({})

it.each(['remove-first', 'add-first'])(
	'keeps token retargeting separate from same-slot replacement (%s)',
	(order) => {
		const token = Symbol('service')
		const previous = Symbol('previous')
		const next = Symbol('next')
		const required = Symbol('required consumer')
		const optional = Symbol('optional consumer')
		const stable = Symbol('stable')
		const draft = new DraftGraph()
		draft.put({ key: previous, tokens: [token], create })
		draft.put({ key: required, deps: [token], create })
		draft.put({ key: optional, optionalDeps: [token], create })
		draft.put({ key: stable, create })
		const before = build(draft).commit()

		if (order === 'remove-first') draft.remove(previous)
		draft.put({ key: next, tokens: [token, previous], create })
		if (order === 'add-first') draft.remove(previous)
		draft.put({ key: stable, create: () => ({ revision: 2 }) })

		const { graph, delta, commit } = build(draft)
		expect(delta.removed).toEqual([previous])
		expect(delta.added).toEqual([next])
		expect(delta.replaced).toEqual([stable])
		expect(graph.slotOf(stable)).toBe(before.slotOf(stable))
		expect(delta.affected).toEqual(expect.arrayContaining([required, optional]))
		expect(graph.hasRequiredDependency(required, next)).toBe(true)
		expect(graph.hasRequiredDependency(required, previous)).toBe(false)
		expect(graph.hasRequiredDependency(optional, next)).toBe(false)
		expect(graph.optionalDepSlotsOf(graph.slotOf(optional)!)).toEqual([graph.slotOf(next)])
		expect(graph.optionalDependentSlotsOf(graph.slotOf(next)!)).toEqual([graph.slotOf(optional)])
		expect(graph.resolve(previous)).toBe(next)
		expect(draft.graph).toBe(before)
		commit()
		expect(before.resolve(token)).toBe(previous)
		expect(before.hasRequiredDependency(required, previous)).toBe(true)
		expect(before.optionalDepSlotsOf(before.slotOf(optional)!)).toEqual([before.slotOf(previous)])
	},
)

it('follows staged required edges for cascade removal and excludes optional observers', () => {
	const draft = new DraftGraph()
	draft.put({ key: 'original', tokens: ['service'], create })
	draft.put({ key: 'client', deps: ['service'], create })
	draft.put({ key: 'child', deps: ['client'], create })
	draft.put({ key: 'observer', optionalDeps: ['service'], create })
	build(draft).commit()
	expect(draft.collectCascadeTargets('original')).toEqual(new Set(['original', 'client', 'child']))

	draft.put({ key: 'original', create })
	draft.put({ key: 'next', tokens: ['service'], create })
	draft.put({ key: 'child', deps: ['original'], create })
	draft.put({ key: 'new client', deps: ['client'], create })
	expect(draft.collectCascadeTargets('original')).toEqual(new Set(['original', 'child']))
	expect(draft.collectCascadeTargets('next')).toEqual(new Set(['next', 'client', 'new client']))
	draft.remove('client')
	expect(draft.collectCascadeTargets('next')).toEqual(new Set(['next']))
})

it('links a missing optional dependency when its token appears and withdraws it on removal', () => {
	const draft = new DraftGraph()
	draft.put({ key: 'consumer', optionalDeps: ['service'], create })
	const absent = build(draft).commit()
	const consumer = absent.slotOf('consumer')!
	expect(absent.optionalDepSlotsOf(consumer)).toEqual([])

	draft.put({ key: 'service', create })
	const added = build(draft)
	added.commit()
	expect(added.graph.optionalDepSlotsOf(consumer)).toEqual([added.graph.slotOf('service')])
	expect(added.delta.affected).toContain('consumer')

	draft.remove('service')
	const removed = build(draft)
	removed.commit()
	expect(removed.graph.optionalDepSlotsOf(consumer)).toEqual([])
	expect(removed.delta.affected).toContain('consumer')
	expect(added.graph.optionalDepSlotsOf(consumer)).toEqual([added.graph.slotOf('service')])
})

it('rejects an incremental token collision and keeps the committed resolution', () => {
	const draft = new DraftGraph()
	draft.put({ key: 'provider', tokens: ['service'], create })
	build(draft).commit()

	draft.put({ key: 'service', create })
	const conflict = draft.build()
	if (conflict.ok) throw new Error('Expected a token conflict')
	expect(conflict.err.issues).toMatchObject([{ kind: 'token_conflict' }])
	expect(conflict.err.format((key) => `@${String(key)}`)).toBe(
		'[token_conflict] @service | owners: @provider, @service',
	)
	expect(draft.graph.resolve('service')).toBe('provider')
})

it('rejects a missing required input even when the provider keeps the same tokens', () => {
	const draft = new DraftGraph()
	draft.put({ key: 'service', create })
	const before = build(draft).commit()

	draft.put({ key: 'service', deps: ['missing'], create })
	expect(draft.build()).toMatchObject({
		ok: false,
		err: { issues: [{ kind: 'missing_dependency', nodeKey: 'service', token: 'missing' }] },
	})
	draft.reset()
	expect(build(draft).graph).toBe(before)
})

it('commits the prepared snapshot while keeping subsequently staged declarations', () => {
	const draft = new DraftGraph()
	draft.put({ key: 'provider', create })
	draft.put({ key: 'temporary', create })
	const prepared = build(draft)

	draft.remove('temporary')
	draft.put({ key: 'consumer', deps: ['provider'], create })
	prepared.commit()
	expect(draft.graph.has('temporary')).toBe(true)
	expect(draft.graph.has('consumer')).toBe(false)
	const next = build(draft)
	expect(next.delta.removed).toEqual(['temporary'])
	expect(next.commit().hasRequiredDependency('consumer', 'provider')).toBe(true)
})

it('rejects a cycle containing an optional edge', () => {
	const draft = new DraftGraph()
	draft.put({ key: 'left', deps: ['right'], create })
	draft.put({ key: 'right', optionalDeps: ['left'], create })
	expect(draft.build()).toMatchObject({
		ok: false,
		err: { issues: [{ kind: 'circular_dependency' }] },
	})
})

it('validates deep graphs and reports a cycle without exhausting the JavaScript call stack', () => {
	const keys = Array.from({ length: 12_000 }, () => Symbol())
	const first = keys[0]!
	const last = keys.at(-1)!
	const draft = new DraftGraph()
	for (let index = 0; index < keys.length - 1; index++) {
		draft.put({ key: keys[index]!, deps: [keys[index + 1]!], create })
	}
	draft.put({ key: last, create })
	build(draft).commit()

	draft.put({ key: last, deps: [first], create })
	const cycle = draft.build()
	if (cycle.ok === true) throw new Error('Expected a cycle through the entire graph')
	const issue = cycle.err.issues.find((candidate) => candidate.kind === 'circular_dependency')
	expect(issue?.chain).toHaveLength(keys.length + 1)
})

it('moves a shared token without duplicating reverse edges or rewriting retained snapshots', () => {
	const draft = new DraftGraph()
	const consumers = Array.from({ length: 130 }, () => Symbol())
	draft.put({ key: 'left', tokens: ['a', 'b'], create })
	draft.put({ key: 'right', create })
	for (const key of consumers)
		draft.put({ key, deps: ['a', 'b'], optionalDeps: ['a', 'b'], create })
	const before = build(draft).commit()
	const left = before.slotOf('left')!
	const right = before.slotOf('right')!
	const slots = consumers.map((key) => before.slotOf(key)!)

	draft.put({ key: 'right', tokens: ['b'], create })
	expect(draft.build().ok).toBe(false)
	draft.put({ key: 'left', tokens: ['a'], create })
	const after = build(draft).commit()
	expect(before.depSlotsOf(slots[0]!)).toEqual([left, left])
	expect(before.optionalDepSlotsOf(slots[0]!)).toEqual([left])
	expect(after.depSlotsOf(slots[0]!)).toEqual([left, right])
	expect(after.optionalDepSlotsOf(slots[0]!)).toEqual([left, right])
	expect(before.dependentSlotsOf(left)).toEqual(slots)
	expect(before.dependentSlotsOf(right)).toEqual([])
	expect(before.optionalDependentSlotsOf(right)).toEqual([])
	expect(after.dependentSlotsOf(left)).toEqual(slots)
	expect(after.dependentSlotsOf(right)).toEqual(slots)
	expect(after.optionalDependentSlotsOf(right)).toEqual(slots)
})

it('preserves a reverted binding when an older prepared edit is published', () => {
	const draft = new DraftGraph()
	draft.put({ key: 'a', create })
	draft.put({ key: 'b', create })
	const original = { key: 'consumer', deps: ['a'], create }
	draft.put(original)
	build(draft).commit()
	draft.put({ ...original, deps: ['b'] })
	const prepared = build(draft)
	draft.put(original)
	expect(prepared.commit().hasRequiredDependency('consumer', 'b')).toBe(true)
	const next = build(draft)
	expect(next.delta.replaced).toEqual(['consumer'])
	expect(next.commit().hasRequiredDependency('consumer', 'a')).toBe(true)
	expect(draft.hasPendingChanges()).toBe(false)
})

it('keeps both constructor positions but visits one provider when checking cycles', () => {
	const draft = new DraftGraph()
	draft.put({ key: 'consumer', deps: ['api', 'provider'], create })
	draft.put({ key: 'provider', tokens: ['api'], create })
	const graph = build(draft).commit()
	const provider = graph.slotOf('provider')!
	const consumer = graph.slotOf('consumer')!
	expect(graph.depSlotsOf(consumer)).toEqual([provider, provider])
	expect(graph.orderDepSlotsOf(consumer)).toEqual([provider])

	draft.put({ key: 'provider', tokens: ['api'], deps: ['consumer'], create })
	const result = draft.build()
	if (result.ok) throw new Error('Expected a dependency cycle')
	expect(result.err.issues.map((issue) => issue.kind)).toEqual(['circular_dependency'])
})

it('drops cancelled edits without publishing a different graph', () => {
	const draft = new DraftGraph()
	const provider = { key: 'provider', create }
	draft.put(provider)
	const committed = build(draft).commit()
	draft.remove(provider.key)
	draft.put(provider)
	draft.put({ key: 'temporary', create })
	draft.remove('temporary')
	expect(draft.hasPendingChanges()).toBe(false)
	expect(build(draft).commit()).toBe(committed)
})

it('rejects committing a stale build after a newer snapshot has already been published', () => {
	const draft = new DraftGraph()
	draft.put({ key: 'a', create })
	const first = build(draft)
	draft.put({ key: 'b', create })
	const second = build(draft)
	const published = second.commit()
	expect(() => first.commit()).toThrow(/stale/i)
	expect(() => second.commit()).toThrow(/stale/i)
	expect(draft.graph).toBe(published)
	expect(draft.graph.has('a')).toBe(true)
	expect(draft.graph.has('b')).toBe(true)
})

it('reuses required input arrays without allocation when no optional or duplicate edges exist', () => {
	const draft = new DraftGraph()
	draft.put({ key: 'a', create })
	draft.put({ key: 'b', create })
	draft.put({ key: 'consumer', deps: ['a', 'b'], create })
	draft.put({ key: 'repeating', deps: ['a', 'b', 'a'], create })
	const graph = build(draft).commit()
	const consumer = graph.slotOf('consumer')!
	const repeating = graph.slotOf('repeating')!
	expect(graph.orderDepSlotsOf(consumer)).toBe(graph.depSlotsOf(consumer))
	expect(graph.depSlotsOf(repeating)).toEqual([
		graph.slotOf('a'),
		graph.slotOf('b'),
		graph.slotOf('a'),
	])
	expect(graph.orderDepSlotsOf(repeating)).toEqual([graph.slotOf('a'), graph.slotOf('b')])
	expect(graph.orderDepSlotsOf(repeating)).toBe(graph.orderDepSlotsOf(repeating))

	// Emptying and rebuilding cleanly starts from fresh non-overlay indexes.
	for (const key of ['consumer', 'repeating', 'a', 'b']) draft.remove(key)
	build(draft).commit()
	expect(draft.graph.activeCount()).toBe(0)
	draft.put({ key: 'fresh', tokens: ['alias'], create })
	draft.put({ key: 'reader', deps: ['alias'], optionalDeps: ['missing'], create })
	const rebuilt = build(draft).commit()
	expect(rebuilt.resolve('alias')).toBe('fresh')
	expect(rebuilt.hasRequiredDependency('reader', 'fresh')).toBe(true)
	expect(rebuilt.optionalTokenConsumerSlotsOf('missing')).toEqual([rebuilt.slotOf('reader')])
})
