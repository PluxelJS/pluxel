import type { CommandErrorClass } from '../failures'
import type { CommandObjectSchema, CommandSchema, PublishedCommandDescriptor } from '../types'

export const commandApiMembers: unique symbol = Symbol('Command API members')
declare const apiTree: unique symbol

export interface CommandApiDefinition {
	readonly input: CommandObjectSchema
	readonly output: CommandSchema
	readonly errors?: readonly CommandErrorClass[]
}

export interface CommandApiTree {
	readonly [key: string]: CommandApiDefinition | CommandApiTree
}

export interface CommandApiMember {
	readonly path: string
	readonly command: CommandApiDefinition
	readonly descriptor: PublishedCommandDescriptor
}

export interface CommandApi<Tree extends CommandApiTree = CommandApiTree> {
	readonly [commandApiMembers]: readonly CommandApiMember[]
	readonly [apiTree]?: Tree
}
