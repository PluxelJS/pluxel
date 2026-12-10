import type { AnyTaggedError, Result } from 'better-result'
import type { CommandErrorClass } from './failures'
import type { CommandObjectSchema, PublishedCommandDescriptor, CommandSchema } from './types'

export const commandApiMembers: unique symbol = Symbol('Command API members')
export const executeCommandApi: unique symbol = Symbol('Execute command API')
declare const apiTree: unique symbol

export interface CommandApiDefinition {
	readonly input: CommandObjectSchema
	readonly output: CommandSchema
	readonly errors?: readonly CommandErrorClass[]
}

export interface CommandApiTree {
	readonly [key: string]: CommandApiDefinition | CommandApiTree
}

interface CommandApiMember {
	readonly path: readonly string[]
	readonly command: CommandApiDefinition
	readonly descriptor: PublishedCommandDescriptor
}

export interface CommandApi<Tree extends CommandApiTree = CommandApiTree> {
	readonly [commandApiMembers]: readonly CommandApiMember[]
	readonly [apiTree]?: Tree
}

export interface CommandApiDirectory<ContextEntry> {
	[executeCommandApi](
		command: CommandApiDefinition,
		input: unknown,
		call: { readonly context?: readonly ContextEntry[]; readonly signal: AbortSignal },
	): Promise<Result<unknown, AnyTaggedError>>
}
