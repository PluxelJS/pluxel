import {
	parsePluginDefinitionAddress,
	parsePluginNodeAddress,
	pluginDefinitionAddressEqual,
	pluginNodeIndexKey,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import type { CommandExports } from '@pluxel/commands/internal'
import {
	visitNodeDescriptors,
	type CommandCatalogSnapshot,
	type HostCommandDescriptor,
} from './directory'
import { describeCommand, type AnyCommandDef } from './definition'

export type CommandExportRule = {
	/** '*' explicitly exposes every member of each matching node. Otherwise map public to registered names. */
	readonly members: '*' | Readonly<Record<string, string>>
} & (
	| { readonly node: PluginNodeAddress; readonly group: string }
	| { readonly forksOf: PluginDefinitionAddress; readonly groupPrefix: string }
)

export interface StaticCommandExportRule {
	readonly group: string
	/** A command group or a map from public method to static command definition. */
	readonly members: Readonly<Record<string, AnyCommandDef>>
}

/** Select static contracts for offline generation, or the available members of a committed snapshot. */
export function selectCommandExports(
	rules: readonly StaticCommandExportRule[],
): CommandExports<PluginNodeAddress>
export function selectCommandExports(
	snapshot: CommandCatalogSnapshot,
	rules: readonly CommandExportRule[],
): CommandExports<PluginNodeAddress>
export function selectCommandExports(
	input: CommandCatalogSnapshot | readonly StaticCommandExportRule[],
	rules?: readonly CommandExportRule[],
): CommandExports<PluginNodeAddress> {
	return rules === undefined
		? selectStatic(input as readonly StaticCommandExportRule[])
		: selectSnapshot(input as CommandCatalogSnapshot, rules)
}

function selectStatic(
	rules: readonly StaticCommandExportRule[],
): CommandExports<PluginNodeAddress> {
	const groups = new Map<string, Readonly<Record<string, HostCommandDescriptor>>>()
	for (const { group, members } of rules) {
		if (typeof group !== 'string' || !group.trim())
			throw new TypeError('Expected a nonempty public command group')
		if (!members || typeof members !== 'object' || Array.isArray(members))
			throw new TypeError('Expected command definitions keyed by public method')
		const descriptors = Object.entries(members).map(([method, definition]) => {
			if (!method.trim()) throw new TypeError('Expected a nonempty public command method')
			return [method, describeCommand(definition)] as const
		})
		if (descriptors.length === 0) continue
		if (groups.has(group)) throw new TypeError(`Duplicate public command group "${group}"`)
		groups.set(group, Object.freeze(Object.fromEntries(descriptors)))
	}
	return Object.freeze(Object.fromEntries(groups))
}

function selectSnapshot(
	snapshot: CommandCatalogSnapshot,
	rules: readonly CommandExportRule[],
): CommandExports<PluginNodeAddress> {
	const groups = new Map<string, Readonly<Record<string, HostCommandDescriptor>>>()
	for (const rule of rules) {
		if (
			rule.members !== '*' &&
			(!rule.members || typeof rule.members !== 'object' || Array.isArray(rule.members))
		)
			throw new TypeError('Command publication requires an explicit member map or *')
		const memberEntries = rule.members === '*' ? undefined : Object.entries(rule.members)
		if (memberEntries) {
			for (const [method, name] of memberEntries) {
				if (!method.trim() || typeof name !== 'string' || !name.trim())
					throw new TypeError('Command publication method map requires nonempty names')
			}
		}
		const byGroup = new Map<string, Map<string, HostCommandDescriptor>>()
		if ('node' in rule) {
			if (typeof rule.group !== 'string' || !rule.group.trim())
				throw new TypeError('Expected a nonempty public command group')
			const address = pluginNodeIndexKey(parsePluginNodeAddress(rule.node))
			visitNodeDescriptors(snapshot, address, (descriptor) => add(rule.group, descriptor))
		} else {
			if (typeof rule.groupPrefix !== 'string')
				throw new TypeError('Expected a public command group prefix')
			const definition = parsePluginDefinitionAddress(rule.forksOf)
			for (const descriptor of snapshot.descriptors) {
				const { node } = descriptor
				if (node.variant === 'fork' && pluginDefinitionAddressEqual(node.definition, definition))
					add(rule.groupPrefix + node.forkId, descriptor)
			}
		}
		for (const [group, descriptors] of byGroup) {
			const selected =
				memberEntries === undefined
					? descriptors
					: new Map(
							memberEntries.flatMap(([method, name]) => {
								const descriptor = descriptors.get(name)
								return descriptor ? [[method, descriptor] as const] : []
							}),
						)
			if (selected.size === 0) continue
			if (groups.has(group)) throw new TypeError(`Duplicate public command group "${group}"`)
			groups.set(group, Object.freeze(Object.fromEntries(selected)))
		}
		function add(group: string, descriptor: HostCommandDescriptor) {
			if (typeof group !== 'string' || !group.trim())
				throw new TypeError('Expected a nonempty public command group')
			let methods = byGroup.get(group)
			if (!methods) byGroup.set(group, (methods = new Map()))
			methods.set(descriptor.name, descriptor)
		}
	}
	return Object.freeze(Object.fromEntries(groups))
}
