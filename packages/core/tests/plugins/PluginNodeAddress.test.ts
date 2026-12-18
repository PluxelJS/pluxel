import {
	BasePlugin,
	DetachedPluginTargetError,
	Plugin,
	definePluginRef,
	formatPluginNodeReference,
	isForkablePlugin,
	parsePluginNodeAddress,
	resolvePluginDefinitionAddress,
	resolvePluginNodeAddress,
	type PluginConstructor,
} from '@pluxel/core'
import {
	createPluginControlReference,
	type PluginDescriptor,
} from '@pluxel/core/internal/control-reference'
import {
	resolveDefinitionTarget,
	resolveNodeTarget,
	resolveSourceTestTarget,
} from '@pluxel/core/internal/plugin-target'
import { requirePluginService } from '@pluxel/core/internal'
import { expect, it } from 'vitest'
import { createCoreTestHost } from '../../src/internal-test'

let constructions = 0
abstract class AddressToken extends BasePlugin {}

@Plugin({ provides: AddressToken })
class AddressOwner extends AddressToken {
	static readonly forkable = true
	constructor() {
		super()
		constructions++
	}
}

@Plugin()
class SingleNode extends BasePlugin {}

const AddressOwnerRef = definePluginRef<AddressOwner>()
const AddressTokenRef = definePluginRef<AddressToken>()

it('projects pure canonical addresses and evidence-bearing fork targets before any instance exists', async () => {
	const defaultNode = AddressOwner.nodeAddress()
	const east = AddressOwner.fork('east')
	const eastNode = east.nodeAddress()
	expect(constructions).toBe(0)
	expect(AddressOwner.definitionAddress()).toBe(defaultNode.definition)
	expect(east.definitionAddress()).toBe(defaultNode.definition)
	expect(eastNode.definition).toBe(defaultNode.definition)
	expect(AddressToken.definitionAddress().exportName).toBe('AddressToken')
	expect(AddressToken.definitionAddress()).toBe(AddressToken.definitionAddress())
	expect(Object.isFrozen(AddressToken.definitionAddress())).toBe(true)
	expect(AddressOwner.nodeAddress()).toBe(defaultNode)

	// Pure canonical addresses hit the identity cache with zero reallocation and carry no symbols.
	expect(parsePluginNodeAddress(defaultNode)).toBe(defaultNode)
	expect(parsePluginNodeAddress(eastNode)).toBe(eastNode)
	expect(Object.getOwnPropertySymbols(defaultNode)).toHaveLength(0)
	expect(Object.getOwnPropertySymbols(eastNode)).toHaveLength(0)
	expect(eastNode).toEqual({
		definition: defaultNode.definition,
		variant: 'fork',
		forkId: 'east',
	})
	expect(Object.isFrozen(east)).toBe(true)
	expect(Object.isFrozen(eastNode)).toBe(true)
	expect(Object.isFrozen(defaultNode.definition)).toBe(true)
	expect(Object.isFrozen(defaultNode.definition.entry)).toBe(true)
	expect(formatPluginNodeReference(eastNode)).toContain('east')

	await using host = createCoreTestHost()
	const instance = await host.add(AddressOwner)
	expect(instance.ctx.pluginInfo.nodeAddress).toEqual(defaultNode)
	const forkInstance = await host.add(east)
	expect(forkInstance.ctx.pluginInfo.nodeAddress).toEqual(eastNode)
	const runtime = requirePluginService(instance.ctx)
	const adjacency = runtime.readCommittedDependencyAdjacency()
	expect(adjacency.nodes).toHaveLength(2)
	expect(runtime.nodeAddressOf(runtime.resolvePluginNode(defaultNode)!)).toBe(
		instance.ctx.pluginInfo.nodeAddress,
	)
	expect(runtime.nodeAddressOf(runtime.resolvePluginNode(eastNode)!)).toBe(
		forkInstance.ctx.pluginInfo.nodeAddress,
	)
	for (const node of [
		instance.ctx.pluginInfo.nodeAddress,
		forkInstance.ctx.pluginInfo.nodeAddress,
		...adjacency.nodes,
	]) {
		expect(Object.getOwnPropertySymbols(node)).toHaveLength(0)
	}
	expect(constructions).toBe(2)
})

it('projects zero-load PluginRef pure addresses without constructing', () => {
	expect(AddressOwnerRef.definitionAddress()).toEqual(AddressOwner.definitionAddress())
	expect(AddressTokenRef.definitionAddress()).toEqual(AddressToken.definitionAddress())
	const refDefault = AddressOwnerRef.nodeAddress()
	expect(AddressOwnerRef.nodeAddress()).toBe(refDefault)
	expect(parsePluginNodeAddress(refDefault)).toBe(refDefault)
	expect(refDefault).toEqual(AddressOwner.nodeAddress())
	const refFork = AddressOwnerRef.nodeAddress('east')
	expect(parsePluginNodeAddress(refFork)).toBe(refFork)
	expect(refFork).toEqual(AddressOwner.fork('east').nodeAddress())
	expect('forkNodeAddress' in AddressOwnerRef).toBe(false)
	expect(() => AddressOwnerRef.nodeAddress(undefined as any)).toThrow(/fork id/i)
	expect(() => AddressOwnerRef.nodeAddress('')).toThrow(/fork id/i)
	expect(resolvePluginDefinitionAddress(AddressOwnerRef)).toEqual(AddressOwner.definitionAddress())
	expect(() => resolvePluginNodeAddress(AddressOwnerRef as never)).toThrow(/PluginRef/)
	expect(resolvePluginNodeAddress(refDefault)).toBe(refDefault)
	expect(resolvePluginNodeAddress(refFork)).toBe(refFork)
})

it('checks own forkable literal via isForkablePlugin without walking the prototype chain', () => {
	class InheritedForkable extends AddressOwner {}
	class FalseForkable extends BasePlugin {
		static readonly forkable = false as unknown as true
	}
	class StringForkable extends BasePlugin {
		static readonly forkable = 'true' as unknown as true
	}

	expect(isForkablePlugin(AddressOwner)).toBe(true)
	expect(isForkablePlugin(SingleNode)).toBe(false)
	expect((InheritedForkable as { forkable?: unknown }).forkable).toBe(true)
	expect(isForkablePlugin(InheritedForkable)).toBe(false)
	expect(isForkablePlugin(FalseForkable)).toBe(false)
	expect(isForkablePlugin(StringForkable)).toBe(false)

	const dynamicCtor: PluginConstructor = AddressOwner
	expect(isForkablePlugin(dynamicCtor)).toBe(true)
	if (!isForkablePlugin(dynamicCtor)) {
		throw new Error('Expected AddressOwner to satisfy isForkablePlugin')
	}
	expect(dynamicCtor.fork('east').nodeAddress()).toEqual(AddressOwner.fork('east').nodeAddress())
})

it('rejects abstract, unlowered, inherited, non-forkable, and malformed identities without constructing', () => {
	class Unlowered extends BasePlugin {}
	class UnloweredChild extends AddressOwner {}
	expect(() => (AddressToken as any).nodeAddress()).toThrow('Abstract Plugin tokens')
	expect(() => (AddressToken as any).fork('east')).toThrow('Abstract Plugin tokens')
	expect(() => (SingleNode as any).fork('east')).toThrow(/forkable/i)
	expect(() => Unlowered.nodeAddress()).toThrow('was not lowered')
	expect(() => UnloweredChild.nodeAddress()).toThrow('was not lowered')
	expect(() => Unlowered.definitionAddress()).toThrow('was not lowered')
	expect(() => UnloweredChild.definitionAddress()).toThrow('was not lowered')
	for (const forkId of ['', 'bad/id', 'a'.repeat(65)]) {
		expect(() => AddressOwner.fork(forkId)).toThrow('fork id')
	}
})

it('normalizes target unions and fails closed with DetachedPluginTargetError on copied or foreign targets', () => {
	const digest = `sha256:${'a'.repeat(64)}`
	const forkableDescriptor = createPluginControlReference({
		format: 3,
		definition: AddressOwner.definitionAddress(),
		forkable: true,
		contracts: { config: null, instance: digest },
	})
	const singleDescriptor = createPluginControlReference({
		format: 3,
		definition: SingleNode.definitionAddress(),
		forkable: false,
		contracts: { config: null, instance: digest },
	})

	expect('fork' in forkableDescriptor).toBe(true)
	expect('fork' in singleDescriptor).toBe(false)

	const sourceFork = AddressOwner.fork('east')
	const controlFork = (
		forkableDescriptor as unknown as PluginDescriptor<
			Record<string, unknown>,
			Record<string, unknown>,
			object,
			true
		>
	).fork('east')

	expect(resolveNodeTarget(AddressOwner)).toEqual({
		kind: 'constructor',
		implementation: AddressOwner,
		address: AddressOwner.nodeAddress(),
	})
	expect(resolveNodeTarget(sourceFork)).toEqual({
		kind: 'constructor',
		implementation: AddressOwner,
		address: sourceFork.nodeAddress(),
	})
	expect(resolveNodeTarget(forkableDescriptor)).toMatchObject({
		kind: 'control',
		address: forkableDescriptor.nodeAddress(),
	})
	expect(resolveNodeTarget(controlFork)).toMatchObject({
		kind: 'control',
		address: controlFork.nodeAddress(),
	})
	expect(resolveNodeTarget(sourceFork.nodeAddress())).toEqual({
		kind: 'address',
		address: sourceFork.nodeAddress(),
	})
	expect(resolveSourceTestTarget(AddressOwner)).toEqual({
		implementation: AddressOwner,
		address: AddressOwner.nodeAddress(),
	})
	expect(resolveSourceTestTarget(sourceFork)).toEqual({
		implementation: AddressOwner,
		address: sourceFork.nodeAddress(),
	})
	expect(() => resolveSourceTestTarget(forkableDescriptor as never)).toThrow(
		/concrete Plugin class/,
	)
	expect(() => resolveSourceTestTarget(AddressOwner.nodeAddress() as never)).toThrow(
		/concrete Plugin class/,
	)

	// Pure canonical addresses survive JSON round-trip without throwing.
	const defaultNode = AddressOwner.nodeAddress()
	expect(resolvePluginNodeAddress(JSON.parse(JSON.stringify(defaultNode)))).toEqual(defaultNode)
	expect(resolveDefinitionTarget(sourceFork)).toEqual(AddressOwner.definitionAddress())
	expect(resolveDefinitionTarget(controlFork)).toEqual(AddressOwner.definitionAddress())

	// Copying or shallow-cloning any marked target fails closed with DetachedPluginTargetError.
	for (const original of [sourceFork, forkableDescriptor, controlFork]) {
		for (const copied of [{ ...original }, Object.assign({}, original)]) {
			expect(() => resolvePluginNodeAddress(copied as never)).toThrow(DetachedPluginTargetError)
			expect(() => resolvePluginDefinitionAddress(copied as never)).toThrow(
				DetachedPluginTargetError,
			)
			let caught: unknown
			try {
				resolveNodeTarget(copied as never)
			} catch (error) {
				caught = error
			}
			expect(caught).toBeInstanceOf(DetachedPluginTargetError)
			expect((caught as DetachedPluginTargetError).code).toBe('detached_plugin_target')
		}
	}

	// Copied PluginRef also fails closed with DetachedPluginTargetError.
	for (const copiedRef of [{ ...AddressOwnerRef }, Object.assign({}, AddressOwnerRef)]) {
		expect(() => resolvePluginDefinitionAddress(copiedRef as never)).toThrow(
			DetachedPluginTargetError,
		)
	}

	// Cross-realm / foreign marked objects fail closed instead of falling back to pure addresses.
	const foreignTarget = Object.freeze({
		...AddressOwner.nodeAddress(),
		[Symbol.for('@pluxel/core/plugin-target')]: Object.freeze({}),
	})
	expect(() => resolveNodeTarget(foreignTarget as never)).toThrow(DetachedPluginTargetError)
	expect(() => resolvePluginNodeAddress(foreignTarget as never)).toThrow(DetachedPluginTargetError)
})
