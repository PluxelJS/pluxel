import { formatPluginDefinitionReference, pluginDefinitionIndexKey } from '@pluxel/core'
import { CommandConfigError } from '../failures'
import { commandApiMembers, type CommandApi } from '../internal/command-api'
import { assertCommandPath, assertCommandSegment } from '../internal/path'
import {
	dataEntries,
	readCommandDefinition,
	type AnyCommandDef,
	type CommandTree,
} from './definition'

/** Compose the public command API independently of any Host or deployment. */
export function defineCommandApi<const Tree extends CommandTree>(tree: Tree): CommandApi<Tree> {
	const members: CommandApi[typeof commandApiMembers][number][] = []
	const ancestors = new Set<unknown>()
	const mountedTargets = new Map<string, string>()

	function visit(branch: unknown, prefix: readonly string[]): void {
		const label = prefix.join('.') || 'command API'
		if (ancestors.has(branch))
			throw new CommandConfigError({ message: 'Circular command API at ' + label })
		const fields = dataEntries(branch, label)
		if (prefix.length > 0 && fields.length === 0)
			throw new CommandConfigError({ message: 'Expected at least one command at ' + label })
		ancestors.add(branch)
		for (const [key, value] of fields) {
			assertCommandSegment(key)
			const next = [...prefix, key]
			const path = next.join('.')
			const metadata = readCommandDefinition(value)
			if (metadata) {
				try {
					assertCommandPath(path)
				} catch (error) {
					throw new CommandConfigError({
						message: error instanceof Error ? error.message : 'Invalid command path',
					})
				}
				const targetKey = `${pluginDefinitionIndexKey(metadata.definition)}\0${metadata.name}`
				const existing = mountedTargets.get(targetKey)
				if (existing !== undefined) {
					throw new CommandConfigError({
						message: `Command ${formatPluginDefinitionReference(metadata.definition)} / ${metadata.name} is already mounted at "${existing}" and cannot be mounted again at "${path}"`,
						details: {
							definition: formatPluginDefinitionReference(metadata.definition),
							command: metadata.name,
							reason: 'duplicate',
						},
					})
				}
				mountedTargets.set(targetKey, path)
				members.push(
					Object.freeze({
						path,
						command: value as AnyCommandDef,
						descriptor: metadata.plan().descriptor,
					}),
				)
			} else {
				visit(value, next)
			}
		}
		ancestors.delete(branch)
	}
	visit(tree, [])
	return Object.freeze({ [commandApiMembers]: Object.freeze(members) })
}
