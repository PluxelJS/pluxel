import {
	BasePlugin,
	formatPluginNodeReference,
	parsePluginNodeAddress,
	pluginDefinitionAddressEqual,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
	type PluginToken,
} from '@pluxel/core'
import type { AnyTaggedError } from '@pluxel/core/better-result'
import {
	CommandError,
	type CommandAnnotations,
	type ObjectSchema,
	type Schema,
	type Wire,
} from '@pluxel/commands'
import type { ArgvBinding } from '@pluxel/commands/argv'
import { preparePublishedCommand, type CommandErrorClass } from '@pluxel/commands/internal'
import {
	compileContextFields,
	type ContextFields,
	type ContextSpec,
	type HostCommandContext,
} from './context'
import type { HostCommandDescriptor } from './directory'

export declare const commandDefinitionBrand: unique symbol
declare const commandGroupBrand: unique symbol

export interface CommandDef<
	I extends ObjectSchema,
	O extends Schema,
	C extends ContextSpec = {},
	E extends AnyTaggedError = never,
> {
	readonly [commandDefinitionBrand]: true
	readonly name: string
	readonly definition: PluginDefinitionAddress
	readonly node: PluginNodeAddress
	readonly description: string
	readonly input: I
	readonly output: O
	readonly cli?: ArgvBinding<Wire<I>>
	readonly annotations?: CommandAnnotations
	readonly context?: C
	readonly errors?: readonly CommandErrorClass<E>[]
	/** Select the default node or a fork of this command's owning definition. */
	on(node: PluginNodeAddress): CommandDef<I, O, C, E>
}

export type AnyCommandDef = CommandDef<any, any, ContextSpec, AnyTaggedError>
type CommandMembers = Readonly<Record<string, AnyCommandDef>>
export type CommandGroup<Members extends CommandMembers = CommandMembers> = Members & {
	readonly [commandGroupBrand]: true
}

type CommandSpec = {
	readonly description: string
	readonly input: ObjectSchema
	readonly output: Schema
	readonly cli?: ArgvBinding<any>
	readonly annotations?: CommandAnnotations
	readonly context?: ContextSpec
	readonly errors?: readonly CommandErrorClass[]
}

type CommandSpecs = Readonly<Record<string, CommandSpec>>
type SpecContexts<S extends CommandSpec> = S extends {
	readonly context?: infer C extends ContextSpec
}
	? C
	: {}
type SpecErrors<S extends CommandSpec> = S extends {
	readonly errors?: readonly CommandErrorClass<infer E>[]
}
	? E
	: never
type Definitions<S extends CommandSpecs> = {
	readonly [K in keyof S]: CommandDef<
		S[K]['input'],
		S[K]['output'],
		SpecContexts<S[K]>,
		SpecErrors<S[K]>
	>
}

type CheckedSpecs<S extends CommandSpecs> = {
	readonly [K in keyof S]: {
		readonly context?: ContextFields<SpecContexts<S[K]>>
		readonly cli?: ArgvBinding<Wire<S[K]['input']>>
	} & { readonly [Field in Exclude<keyof S[K], keyof CommandSpec>]: never }
} & { readonly dispose?: never }

type CommandRun = Omit<HostCommandContext, 'get'>
const groups = new WeakSet<object>()
const definitions = new WeakMap<object, DefinitionMetadata>()

interface DefinitionMetadata {
	readonly source: DefinitionSource
	readonly selectedNode?: PluginNodeAddress
}

interface DefinitionSource {
	readonly owner: PluginToken
	readonly name: string
	readonly spec: CommandSpec
	plan(node: PluginNodeAddress): ReturnType<typeof compileDefinition>
}

function compileDefinition(name: string, spec: CommandSpec) {
	const { context, ...config } = spec
	const fields = compileContextFields(context, name)
	const plan = preparePublishedCommand<ObjectSchema, Schema, CommandRun, AnyTaggedError>({
		...config,
		name,
		requiredContexts: fields.map(([, key]) => key.name),
	})
	return { ...plan, fields }
}

function definitionSource(owner: PluginToken, name: string, spec: CommandSpec): DefinitionSource {
	let compiled: ReturnType<typeof compileDefinition> | undefined
	return {
		owner,
		name,
		spec,
		plan(node) {
			try {
				return (compiled ??= compileDefinition(name, spec))
			} catch (cause) {
				if (!(cause instanceof CommandError) || cause.code !== 'COMMAND_CONFIG') throw cause
				const reference = formatPluginNodeReference(node)
				throw new CommandError('COMMAND_CONFIG', cause.publicMessage, {
					message: `${reference} / ${name}: ${cause.message}`,
					details: { ...cause.details, node: reference, command: name },
					cause,
				})
			}
		},
	}
}

function createDefinition(
	source: DefinitionSource,
	selectedNode?: PluginNodeAddress,
): AnyCommandDef {
	const definition = Object.freeze({
		...source.spec,
		name: source.name,
		get definition() {
			return source.owner.address()
		},
		get node() {
			return selectedNode ?? parsePluginNodeAddress(source.owner.nodeAddress())
		},
		on(node: PluginNodeAddress) {
			const address = parsePluginNodeAddress(node)
			if (!pluginDefinitionAddressEqual(source.owner.address(), address.definition))
				throw new CommandError(
					'COMMAND_CONFIG',
					'Select a node of the command’s owning Plugin definition',
				)
			return createDefinition(source, address)
		},
	}) as AnyCommandDef
	definitions.set(definition, { source, selectedNode })
	return definition
}

const declarationFields = new Set<PropertyKey>([
	'description',
	'input',
	'output',
	'cli',
	'annotations',
	'context',
	'errors',
])

function plugin<const Specs extends CommandSpecs>(
	owner: PluginToken,
	specs: Specs & CheckedSpecs<Specs>,
): CommandGroup<Definitions<Specs>> {
	if (typeof owner !== 'function' || !(owner.prototype instanceof BasePlugin))
		throw new CommandError('COMMAND_CONFIG', 'Expected the Plugin class that owns these commands')
	if (!specs || typeof specs !== 'object' || Array.isArray(specs))
		throw new CommandError('COMMAND_CONFIG', 'Expected commands keyed by command ID')
	const group = Object.create(null) as Record<string, AnyCommandDef>
	for (const name of Reflect.ownKeys(specs)) {
		if (typeof name !== 'string' || name === 'dispose')
			throw new CommandError('COMMAND_CONFIG', `Invalid command ID ${String(name)}`)
		const spec = specs[name]!
		if (!spec || typeof spec !== 'object' || Array.isArray(spec))
			throw new CommandError('COMMAND_CONFIG', `Expected a static definition for ${name}`)
		for (const field of Reflect.ownKeys(spec)) {
			if (!declarationFields.has(field))
				throw new CommandError(
					'COMMAND_CONFIG',
					`Unknown command definition field ${String(field)}`,
					{
						details: { command: name, field: String(field) },
					},
				)
		}
		group[name] = createDefinition(definitionSource(owner, name, Object.freeze({ ...spec })))
	}
	groups.add(group)
	return Object.freeze(group) as CommandGroup<Definitions<Specs>>
}

/** Static command declarations owned by a Plugin class. Bind its implementations during init(). */
export const defineCommands = Object.freeze({ plugin })

export function readCommandDefinition(definition: object): DefinitionMetadata | undefined {
	return definitions.get(definition)
}

export function isCommandGroup(value: unknown): value is CommandGroup {
	return groups.has(value as object)
}

export function describeCommand(definition: AnyCommandDef): HostCommandDescriptor {
	const metadata = readCommandDefinition(definition)
	if (!metadata) throw new TypeError('Expected a command from defineCommands.plugin()')
	const node = definition.node
	return Object.freeze({ ...metadata.source.plan(node).descriptor, node })
}
