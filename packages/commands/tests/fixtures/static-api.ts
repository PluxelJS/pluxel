import { commandApiMembers, type CommandApi } from '../../src/internal/command-api'
import type { PublishedCommandDescriptor } from '../../src/types'
import { Type } from '../../src/typebox'

interface FixtureTree {
	readonly [key: string]: PublishedCommandDescriptor | FixtureTree
}

export function staticApi(tree: FixtureTree): CommandApi {
	const members: CommandApi[typeof commandApiMembers][number][] = []
	function visit(branch: FixtureTree, parent: readonly string[]) {
		for (const [key, value] of Object.entries(branch)) {
			const segments = [...parent, key]
			if (typeof value.name === 'string') {
				const descriptor = value as PublishedCommandDescriptor
				const command = { input: Type.Object({}), output: Type.Null() }
				members.push({ path: segments.join('.'), command, descriptor })
			} else {
				visit(value as FixtureTree, segments)
			}
		}
	}
	visit(tree, [])
	return { [commandApiMembers]: members }
}
