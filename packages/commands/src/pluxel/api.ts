import { commandApiMembers, type CommandApi } from '../static-api'
import {
	dataEntries,
	readCommandDefinition,
	type AnyCommandDef,
	type CommandTree,
} from './definition'

/** Compose the public command tree independently of any Host or deployment. */
export function defineCommandApi<const Tree extends CommandTree>(tree: Tree): CommandApi<Tree> {
	const members: CommandApi[typeof commandApiMembers][number][] = []
	const ancestors = new Set<unknown>()
	function visit(branch: unknown, path: readonly string[]): void {
		const label = path.join('.') || 'command API'
		if (ancestors.has(branch)) throw new TypeError('Circular command API at ' + label)
		const fields = dataEntries(branch, label)
		if (path.length > 0 && fields.length === 0)
			throw new TypeError('Expected at least one command at ' + label)
		ancestors.add(branch)
		for (const [key, value] of fields) {
			const next = Object.freeze([...path, key])
			const metadata = readCommandDefinition(value)
			if (metadata) {
				members.push(
					Object.freeze({
						path: next,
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
