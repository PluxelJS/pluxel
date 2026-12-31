import { describe, expect, it } from 'vitest'
import {
	comparePluginDefinitionAddress,
	comparePluginNodeAddress,
	encodePluginDefinitionAddressBytes,
	encodePluginNodeAddressBytes,
	formatPluginNodeReference,
	formatPluginNodeRoute,
	parsePluginDefinitionAddress,
	parsePluginEntryAddress,
	parsePluginNodeAddress,
	parsePluginNodeReference,
	parsePluginNodeRoute,
	PluginSlotRegistry,
	pluginDefinitionIndexKey,
	pluginNodeAddressEqual,
	pluginNodeIndexKey,
	type PluginNodeAddress,
} from '../../src/plugins/runtime/identity'
import { BasePlugin } from '@pluxel/core'
import { __setPluginDefinition, PLUGIN_LOWERING_ABI_VERSION } from '../../src/toolchain'

const packageDefault = parsePluginNodeAddress({
	definition: {
		entry: { kind: 'package-root', packageName: '@acme/orders' },
		exportName: 'OrdersPlugin',
	},
	variant: 'default',
})

const sourceFork = parsePluginNodeAddress({
	definition: {
		entry: {
			kind: 'source-entry',
			sourceSpace: 'app',
			path: 'plugins/orders.ts',
		},
		exportName: 'OrdersPlugin',
	},
	variant: 'fork',
	forkId: 'east',
})

describe('Plugin identity', () => {
	it('keeps package subpaths distinct and round-trips references and routes', () => {
		const slots = new PluginSlotRegistry()
		const nodes = ['@acme/orders', 'orders'].flatMap((packageName) =>
			['./plugins', './admin/plugins'].flatMap((subpath) =>
				['default', 'fork'].map((variant) =>
					parsePluginNodeAddress({
						definition: {
							entry: { kind: 'package-subpath', packageName, subpath },
							exportName: 'OrdersPlugin',
						},
						variant,
						...(variant === 'fork' ? { forkId: 'east' } : {}),
					}),
				),
			),
		)
		const keys = new Set(nodes.map(pluginNodeIndexKey))
		expect(keys.size).toBe(nodes.length)
		expect(keys.has(pluginNodeIndexKey(packageDefault))).toBe(false)
		for (const node of nodes) {
			const slot = slots.internNode(node)
			expect(slots.lookupNode(node)).toBe(slot)
			expect(slots.internNode(parsePluginNodeReference(formatPluginNodeReference(node)))).toBe(slot)
			const segments = formatPluginNodeRoute(node).split('/')
			const parsed = parsePluginNodeRoute([...segments, 'view', 'details'])
			expect(parsed.consumedSegments).toBe(segments.length)
			expect(pluginNodeAddressEqual(parsed.nodeAddress, node)).toBe(true)
			expect(pluginNodeAddressEqual(node, packageDefault)).toBe(false)
		}
		expect(formatPluginNodeReference(nodes[0]!)).toBe('package:@acme/orders/plugins::OrdersPlugin')
		expect(formatPluginNodeRoute(nodes[0]!)).toBe(
			'v1/package-subpath/OrdersPlugin/@acme/orders/1/plugins',
		)
	})

	it('orders addresses by the canonical wire bytes across entry kinds, Unicode and forks', () => {
		const nodes = [
			packageDefault,
			sourceFork,
			sourceAddress('plugins/例.ts'),
			sourceAddress('plugins/é.ts'),
			parsePluginNodeAddress({
				definition: {
					entry: { kind: 'package-subpath', packageName: 'p', subpath: './a' },
					exportName: 'A',
				},
				variant: 'default',
			}),
		]
		for (const left of nodes) {
			for (const right of nodes) {
				expect(Math.sign(comparePluginNodeAddress(left, right))).toBe(
					Buffer.compare(encodePluginNodeAddressBytes(left), encodePluginNodeAddressBytes(right)),
				)
				expect(Math.sign(comparePluginDefinitionAddress(left.definition, right.definition))).toBe(
					Buffer.compare(
						encodePluginDefinitionAddressBytes(left.definition),
						encodePluginDefinitionAddressBytes(right.definition),
					),
				)
			}
		}
	})

	it('rejects ambiguous or non-concrete package subpaths', () => {
		for (const subpath of [
			'.',
			'./',
			'plugins',
			'/plugins',
			'./../plugins',
			'./a//b',
			'./a/./b',
			'./node_modules/plugins',
			'./%2e%2e/plugins',
			'./plugins/*',
			'./plugins?mode=1',
			'./plugins#view',
			'./plugins\\admin',
		]) {
			expect(() =>
				parsePluginEntryAddress({ kind: 'package-subpath', packageName: '@acme/orders', subpath }),
			).toThrow(/Plugin/)
		}
		for (const count of ['0', '01', '257', '2']) {
			expect(() =>
				parsePluginNodeRoute([
					'v1',
					'package-subpath',
					'OrdersPlugin',
					'@acme',
					'orders',
					count,
					'plugins',
				]),
			).toThrow(/count/)
		}
	})

	it('parses only the canonical address shape', () => {
		expect(Object.isFrozen(packageDefault)).toBe(true)
		expect(Object.isFrozen(packageDefault.definition)).toBe(true)
		expect(Object.isFrozen(packageDefault.definition.entry)).toBe(true)
		expect(() =>
			parsePluginNodeAddress({
				definition: packageDefault.definition,
				instance: 'default',
			}),
		).toThrow(/variant/)
		expect(() =>
			parsePluginNodeAddress({
				definition: {
					entry: { kind: 'source-entry', source: 'plugins/orders.ts' },
					exportName: 'OrdersPlugin',
				},
				variant: 'default',
			}),
		).toThrow(/source/)
	})

	it('reuses only addresses canonicalized by this evaluated kernel', () => {
		expect(parsePluginEntryAddress(packageDefault.definition.entry)).toBe(
			packageDefault.definition.entry,
		)
		expect(parsePluginDefinitionAddress(packageDefault.definition)).toBe(packageDefault.definition)
		expect(parsePluginNodeAddress(packageDefault)).toBe(packageDefault)

		const merelyFrozen = Object.freeze({
			definition: packageDefault.definition,
			variant: 'default' as const,
		})
		const canonical = parsePluginNodeAddress(merelyFrozen)
		expect(canonical).not.toBe(merelyFrozen)
		expect(parsePluginNodeAddress(canonical)).toBe(canonical)

		const mutable = {
			definition: {
				entry: { kind: 'package-root' as const, packageName: '@acme/first' },
				exportName: 'MutablePlugin',
			},
			variant: 'default' as const,
		}
		const first = parsePluginNodeAddress(mutable)
		mutable.definition.entry.packageName = '@acme/second'
		const second = parsePluginNodeAddress(mutable)
		expect(second).not.toBe(first)
		expect(second.definition.entry).toMatchObject({ packageName: '@acme/second' })
	})

	it('requires every address field to be an own property', () => {
		const inherited = Object.create({
			definition: packageDefault.definition,
			variant: 'default',
		})
		expect(() => parsePluginNodeAddress(inherited)).toThrow(/missing field definition/)
	})

	it('rejects non-canonical source paths and fork ids', () => {
		for (const path of ['/plugins/orders.ts', '../orders.ts', 'plugins\\orders.ts']) {
			expect(() => sourceAddress(path)).toThrow(/source path/)
		}
		expect(() =>
			parsePluginNodeAddress({
				definition: packageDefault.definition,
				variant: 'fork',
				forkId: 'tenant/acme',
			}),
		).toThrow(/fork id/)
	})

	it('limits export names by UTF-8 byte length and rejects unpaired surrogates', () => {
		const parse = (exportName: string) =>
			parsePluginDefinitionAddress({ entry: packageDefault.definition.entry, exportName })
		for (const name of ['a'.repeat(256), '📦'.repeat(64)]) {
			expect(parse(name).exportName).toBe(name)
			expect(() => parse(name + 'a')).toThrow(/256 UTF-8 bytes/)
		}
		expect(() => parse('Orders\ud800')).toThrow(/well-formed Unicode/)
	})

	it('interns equal addresses and keeps source spaces distinct', () => {
		const slots = new PluginSlotRegistry()
		const first = slots.internNode(sourceAddress('plugins/orders.ts'))
		const same = slots.internNode(sourceAddress('plugins/orders.ts'))
		const otherSpace = slots.internNode(sourceAddress('plugins/orders.ts', 'managed'))
		expect(same).toBe(first)
		expect(otherSpace).not.toBe(first)
		expect(first.variant).toBe('default')
	})

	it('keeps constructor and slot address projections referentially stable', () => {
		class StableProjection extends BasePlugin {}
		__setPluginDefinition(StableProjection as never, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: sourceFork.definition,
		})

		const projected = StableProjection.nodeAddress()
		expect(StableProjection.nodeAddress()).toBe(projected)
		expect(parsePluginNodeAddress(projected)).toBe(projected)
		const slots = new PluginSlotRegistry()
		const node = slots.internNode(projected)
		expect(slots.definitionAddress(node.definition)).toBe(slots.definitionAddress(node.definition))
		expect(slots.nodeAddress(node)).toBe(slots.nodeAddress(node))
		expect(parsePluginNodeAddress(slots.nodeAddress(node))).toBe(slots.nodeAddress(node))
	})

	it('looks up canonical addresses without creating definition or node slots', () => {
		const slots = new PluginSlotRegistry()
		expect(slots.lookupDefinition(sourceFork.definition)).toBeUndefined()
		expect(slots.lookupNode(sourceFork)).toBeUndefined()

		const node = slots.internNode(sourceFork)
		expect(slots.lookupDefinition(sourceFork.definition)).toBe(node.definition)
		expect(slots.lookupNode(sourceFork)).toBe(node)
	})

	it('rejects slots from another registry', () => {
		const first = new PluginSlotRegistry()
		const second = new PluginSlotRegistry()
		const definition = first.internDefinition(packageDefault.definition)
		const node = first.defaultNode(definition)

		expect(() => second.defaultNode(definition)).toThrow(/another registry/)
		expect(() => second.definitionAddress(definition)).toThrow(/another registry/)
		expect(() => second.nodeAddress(node)).toThrow(/another registry/)
		expect(() => first.forkNode(definition, 'bad/id')).toThrow(/fork id/)
	})

	it('keeps the wire format and index keys identical for every address kind', () => {
		expect(hex(encodePluginNodeAddressBytes(packageDefault))).toBe(
			'01210000000c4061636d652f6f72646572730000000c4f7264657273506c7567696e',
		)
		const subpath = parsePluginDefinitionAddress({
			entry: { kind: 'package-subpath', packageName: '@acme/orders', subpath: './plugins' },
			exportName: '订单📦',
		})
		const source = sourceAddress(`plugins/${'a'.repeat(255)}例.ts`).definition
		for (const [definition, definitionTag, defaultTag, forkTag] of [
			[packageDefault.definition, '11', '21', '22'],
			[source, '12', '23', '24'],
			[subpath, '13', '25', '26'],
		] as const) {
			const bytes = hex(encodePluginDefinitionAddressBytes(definition))
			expect(bytes.slice(0, 4)).toBe(`01${definitionTag}`)
			expect(pluginDefinitionIndexKey(definition)).toBe(bytes)
			for (const [node, tag, suffix] of [
				[{ definition, variant: 'default' }, defaultTag, ''],
				[{ definition, variant: 'fork', forkId: 'east' }, forkTag, '0000000465617374'],
			] as const) {
				const expected = `01${tag}${bytes.slice(4)}${suffix}`
				expect(hex(encodePluginNodeAddressBytes(node))).toBe(expected)
				expect(pluginNodeIndexKey(node)).toBe(expected)
			}
		}
	})

	it('round-trips canonical node references', () => {
		expect(formatPluginNodeReference(packageDefault)).toBe('package:@acme/orders::OrdersPlugin')
		expect(formatPluginNodeReference(sourceFork)).toBe(
			'source:app/plugins/orders.ts::OrdersPlugin#fork=east',
		)
		const parsedSourceFork = parsePluginNodeReference(formatPluginNodeReference(sourceFork))
		expect(pluginNodeAddressEqual(parsedSourceFork, sourceFork)).toBe(true)
		expect(parsePluginNodeAddress(parsedSourceFork)).toBe(parsedSourceFork)
		const parsedPackageDefault = parsePluginNodeReference(formatPluginNodeReference(packageDefault))
		expect(parsePluginNodeAddress(parsedPackageDefault)).toBe(parsedPackageDefault)
		expect(() => parsePluginNodeReference('package:%40acme/orders::OrdersPlugin')).toThrow(
			/canonical/,
		)
	})

	it('round-trips node routes and leaves suffix segments unconsumed', () => {
		const route = formatPluginNodeRoute(sourceFork)
		expect(route).toBe('v1/fork/east/source/OrdersPlugin/app/2/plugins/orders.ts')
		const rawSegments = [...route.split('/'), 'view', 'details']
		const parsed = parsePluginNodeRoute(rawSegments)
		expect(parsed.consumedSegments).toBe(9)
		expect(rawSegments.slice(parsed.consumedSegments)).toEqual(['view', 'details'])
		expect(pluginNodeAddressEqual(parsed.nodeAddress, sourceFork)).toBe(true)
		expect(() =>
			parsePluginNodeRoute(['v1', 'source', 'OrdersPlugin', 'app', '1', 'plugins%2Forders.ts']),
		).toThrow(/encoded separator/)
	})

	it('rejects duplicate required definition tokens', () => {
		class DuplicateRequirement {}

		expect(() =>
			__setPluginDefinition(DuplicateRequirement as never, {
				abiVersion: PLUGIN_LOWERING_ABI_VERSION,
				kind: 'plugin',
				definition: sourceFork.definition,
				constructorRequires: [packageDefault.definition, packageDefault.definition],
			}),
		).toThrow(/required definition facts.*duplicate/i)
	})
})

function sourceAddress(path: string, sourceSpace = 'app'): PluginNodeAddress {
	return parsePluginNodeAddress({
		definition: {
			entry: { kind: 'source-entry', sourceSpace, path },
			exportName: 'OrdersPlugin',
		},
		variant: 'default',
	})
}

function hex(bytes: Uint8Array): string {
	return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
