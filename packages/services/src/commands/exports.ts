import {
	parsePluginDefinitionAddress,
	parsePluginNodeAddress,
	pluginDefinitionAddressEqual,
	pluginNodeIndexKey,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import type { CommandExports } from '@pluxel/commands/capnweb'
import type { CommandCatalogSnapshot, HostCommandDescriptor } from './directory'

export type CommandExportRule = {
	/** '*' explicitly exposes every member of each matching node. Otherwise map public to registered names. */
	readonly members: '*' | Readonly<Record<string, string>>
} & (
	| { readonly node: PluginNodeAddress; readonly group: string }
	| { readonly forksOf: PluginDefinitionAddress; readonly groupPrefix: string }
)

/** Select committed methods using explicit node and member rules; unavailable nodes stay absent. */
export function selectCommandExports(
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
			for (const descriptor of snapshot.descriptors) {
				if (pluginNodeIndexKey(descriptor.node) === address) add(rule.group, descriptor)
			}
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
