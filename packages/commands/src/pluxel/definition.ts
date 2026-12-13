import { BasePlugin, type PluginDefinitionAddress, type PluginToken } from '@pluxel/core'
import type { AnyTaggedError } from 'better-result'
import { assertDomainErrorClasses, CommandConfigError, type CommandErrorClass } from '../failures'
import { commandDescription } from '../compile'
import { preparePublishedCommand } from '../define'
import type {
	PublishedCommandDescriptor,
	CommandAnnotations,
	CommandObjectSchema,
	CommandSchema,
	CommandWire,
} from '../types'
import type { ArgvBinding } from '../argv/types'
import {
	compileContextFields,
	type ContextFields,
	type ContextSpec,
	type HostCommandContext,
} from './context'

declare const commandSpecBrand: unique symbol
export declare const commandDefinitionBrand: unique symbol
declare const commandGroupBrand: unique symbol

interface CommandSpecOptions<
	I extends CommandObjectSchema,
	O extends CommandSchema,
	C extends ContextSpec,
	E extends AnyTaggedError,
> {
	readonly description: string
	readonly input: I
	readonly output: O
	readonly cli?: ArgvBinding<CommandWire<NoInfer<I>>>
	readonly annotations?: CommandAnnotations
	readonly context?: ContextFields<C>
	readonly errors?: readonly CommandErrorClass<E>[]
}

export interface CommandSpec<
	I extends CommandObjectSchema,
	O extends CommandSchema,
	C extends ContextSpec = {},
	E extends AnyTaggedError = never,
> extends CommandSpecOptions<I, O, C, E> {
	readonly [commandSpecBrand]: { readonly context: C; readonly error: E }
}

export interface CommandDef<
	I extends CommandObjectSchema,
	O extends CommandSchema,
	C extends ContextSpec = {},
	E extends AnyTaggedError = never,
> extends CommandSpecOptions<I, O, C, E> {
	readonly [commandDefinitionBrand]: { readonly context: C; readonly error: E }
	readonly name: string
	readonly definition: PluginDefinitionAddress
}

export type AnyCommandSpec = CommandSpec<any, any, ContextSpec, AnyTaggedError>
export type AnyCommandDef = CommandDef<any, any, ContextSpec, AnyTaggedError>
export interface CommandSpecTree {
	readonly [key: string]: AnyCommandSpec | CommandSpecTree
}

export interface CommandTree {
	readonly [key: string]: AnyCommandDef | CommandTree
}

export type CommandGroup<Tree extends CommandTree = CommandTree> = Tree & {
	readonly [commandGroupBrand]: true
}

type Definitions<Tree extends CommandSpecTree> = {
	readonly [K in keyof Tree]: Tree[K] extends CommandSpec<infer I, infer O, infer C, infer E>
		? CommandDef<I, O, C, E>
		: Tree[K] extends CommandSpecTree
			? CommandGroup<Definitions<Tree[K]>>
			: never
}

type SpecFields = ReturnType<typeof compileContextFields>
type CommandRun = Omit<HostCommandContext, 'get'>
const specFields = new WeakMap<object, SpecFields>()
const groups = new WeakSet<object>()
const definitions = new WeakMap<object, DefinitionMetadata>()

interface DefinitionMetadata {
	readonly owner: PluginToken
	readonly name: string
	readonly spec: AnyCommandSpec
	plan(): ReturnType<typeof prepareCommandSpec>
}

const allowedSpecFields = new Set([
	'description',
	'input',
	'output',
	'cli',
	'annotations',
	'context',
	'errors',
])

export function dataEntries(value: unknown, label: string): [string, unknown][] {
	if (
		value === null ||
		typeof value !== 'object' ||
		![Object.prototype, null].includes(Object.getPrototypeOf(value))
	)
		throw new CommandConfigError({ message: 'Expected a plain object for ' + label })
	return Reflect.ownKeys(value).map((key) => {
		const property = Object.getOwnPropertyDescriptor(value, key)!
		if (typeof key !== 'string' || !property.enumerable || !('value' in property))
			throw new CommandConfigError({
				message: 'Expected an enumerable data property at ' + label + '.' + String(key),
			})
		return [key, property.value]
	})
}

/** Define a reusable command contract. A Plugin or Part supplies its implementation during init. */
export function defineCommandSpec<
	I extends CommandObjectSchema,
	O extends CommandSchema,
	const C extends ContextSpec = {},
	const Errors extends readonly CommandErrorClass[] = readonly [],
>(
	options: Omit<CommandSpecOptions<I, O, C, never>, 'errors'> & { readonly errors?: Errors },
): NoInfer<CommandSpec<I, O, C, InstanceType<Errors[number]>>> {
	for (const [key] of dataEntries(options, 'command spec')) {
		if (!allowedSpecFields.has(key))
			throw new CommandConfigError({
				message: 'Unknown command spec field ' + key,
				details: { field: key },
			})
	}
	const { context, errors, ...contract } = options
	const description = commandDescription(contract.description)
	for (const key of ['input', 'output'] as const) {
		if (!Object.hasOwn(contract, key) || !contract[key] || typeof contract[key] !== 'object')
			throw new CommandConfigError({
				message: 'Command specs require an explicit ' + key + ' schema',
				details: { field: key },
			})
	}
	const fields = compileContextFields(context)
	assertDomainErrorClasses(errors)
	const spec = Object.freeze({
		...contract,
		description,
		...(context !== undefined && { context: Object.freeze(Object.fromEntries(fields)) }),
		...(errors !== undefined && { errors: Object.freeze([...errors]) }),
	}) as CommandSpec<I, O, C, InstanceType<Errors[number]>>
	specFields.set(spec, fields)
	return spec
}

export function isCommandSpec(value: unknown): value is AnyCommandSpec {
	return specFields.has(value as object)
}

export function prepareCommandSpec(
	name: string,
	spec: AnyCommandSpec,
): ReturnType<
	typeof preparePublishedCommand<CommandObjectSchema, CommandSchema, CommandRun, AnyTaggedError>
> & {
	fields: SpecFields
} {
	const { context: _context, ...config } = spec
	const fields = specFields.get(spec)!
	const plan = preparePublishedCommand<
		CommandObjectSchema,
		CommandSchema,
		CommandRun,
		AnyTaggedError
	>({
		...config,
		name,
		requiredContexts: fields.map(([, key]) => key.name),
	})
	return { ...plan, fields }
}

function createDefinition(owner: PluginToken, name: string, spec: AnyCommandSpec): AnyCommandDef {
	let compiled: ReturnType<typeof prepareCommandSpec> | undefined
	const definition = Object.freeze({
		...spec,
		name,
		get definition() {
			return owner.address()
		},
	}) as unknown as AnyCommandDef
	definitions.set(definition, {
		owner,
		name,
		spec,
		plan: () => (compiled ??= prepareCommandSpec(name, spec)),
	})
	return definition
}

export function assertCommandSegment(value: string): void {
	if (value.length === 0 || /[^A-Za-z0-9_-]/.test(value))
		throw new CommandConfigError({
			message:
				'Invalid command tree key ' +
				JSON.stringify(value) +
				'. Use letters, digits, underscores or hyphens.',
		})
}

/** Attach a reusable tree to a Plugin definition. Each leaf is addressed by its dotted path. */
export function definePluginCommands<const Tree extends CommandSpecTree>(
	owner: PluginToken,
	tree: Tree,
): CommandGroup<Definitions<Tree>> {
	if (typeof owner !== 'function' || !(owner.prototype instanceof BasePlugin))
		throw new CommandConfigError({ message: 'Expected the Plugin class that owns these commands' })
	const ancestors = new Set<unknown>()
	function group(branch: unknown, prefix: readonly string[]): CommandGroup {
		const label = prefix.join('.') || 'command tree'
		if (ancestors.has(branch))
			throw new CommandConfigError({ message: 'Circular command tree at ' + label })
		ancestors.add(branch)
		const defined: Record<string, AnyCommandDef | CommandGroup> = Object.create(null)
		for (const [key, value] of dataEntries(branch, label)) {
			assertCommandSegment(key)
			const path = [...prefix, key]
			defined[key] = isCommandSpec(value)
				? createDefinition(owner, path.join('.'), value)
				: group(value, path)
		}
		ancestors.delete(branch)
		groups.add(defined)
		return Object.freeze(defined) as CommandGroup
	}
	return group(tree, []) as CommandGroup<Definitions<Tree>>
}

/** Return the cached wire contract without publishing or acquiring a provider. */
export function describeCommand(definition: AnyCommandDef): PublishedCommandDescriptor {
	const metadata = readCommandDefinition(definition)
	if (!metadata) throw new CommandConfigError({ message: 'Expected a static command definition' })
	return metadata.plan().descriptor
}

export function readCommandDefinition(definition: unknown): DefinitionMetadata | undefined {
	return definitions.get(definition as object)
}

export function isCommandGroup(value: unknown): value is CommandGroup {
	return groups.has(value as object)
}
