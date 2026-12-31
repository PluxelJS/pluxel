import { type BasePlugin, type PluginDefinitionAddress, type PluginRef } from '@pluxel/core'
import { isPluginRef } from '@pluxel/core/internal'
import { Hint, Kind, OptionalKind, ReadonlyKind, TransformKind } from '@sinclair/typebox'
import type { AnyTaggedError } from 'better-result'
import { captureDomainErrors, CommandConfigError, type CommandErrorClass } from '../failures'
import { commandKeywords, commandMetadata, validateStaticCommandText } from '../compile'
import { deepFreeze } from '../internal/freeze'
import { preparePublishedCommand } from '../define'
import { assertCommandSegment } from '../internal/path'
import type {
	CommandPresentation,
	PublishedCommandAnnotations,
	PublishedCommandDescriptor,
	CommandObjectSchema,
	CommandSchema,
	CommandWire,
	Text,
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
	readonly title?: Text
	readonly description: Text
	readonly keywords?: readonly string[]
	readonly input: I
	readonly output: O
	readonly cli?: ArgvBinding<CommandWire<NoInfer<I>>>
	readonly annotations: PublishedCommandAnnotations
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
	readonly definition: PluginDefinitionAddress
	readonly name: string
	readonly spec: AnyCommandSpec
	plan(): ReturnType<typeof prepareCommandSpec>
}

const allowedSpecFields = new Set([
	'title',
	'description',
	'keywords',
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

const schemaSymbols = new Set<symbol>([Kind, OptionalKind, ReadonlyKind, Hint, TransformKind])

/** TypeBox schemas carry symbol metadata and codec functions that JSON cannot represent. */
function snapshotSchema<T extends CommandSchema>(value: T, field: 'input' | 'output'): T {
	const copies = new Map<object, object>()
	function copy(source: unknown, path: string): unknown {
		if (!source || typeof source !== 'object') return source
		const previous = copies.get(source)
		if (previous) {
			if (Object.isFrozen(previous)) return previous
			throw new CommandConfigError({ message: 'Circular command spec at ' + path })
		}
		const array = Array.isArray(source)
		const prototype = Object.getPrototypeOf(source)
		if (!array && prototype !== null && prototype !== Object.prototype)
			throw new CommandConfigError({ message: 'Expected a plain object at ' + path })
		const result = array ? [] : Object.create(prototype)
		copies.set(source, result)
		for (const key of Reflect.ownKeys(source)) {
			if (array && key === 'length') continue
			const property = Object.getOwnPropertyDescriptor(source, key)!
			const child = path + '.' + String(key)
			if (
				!property.enumerable ||
				!('value' in property) ||
				(array && key !== String(result.length)) ||
				(typeof key === 'symbol' && !schemaSymbols.has(key))
			)
				throw new CommandConfigError({
					message: 'Expected an enumerable data property at ' + child,
				})
			Object.defineProperty(result, key, { enumerable: true, value: copy(property.value, child) })
		}
		if (array && result.length !== source.length)
			throw new CommandConfigError({ message: 'Sparse command spec array at ' + path })
		return Object.freeze(result)
	}
	return copy(value, field) as T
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
	const entries = dataEntries(options, 'command spec')
	for (const [key] of entries) {
		if (!allowedSpecFields.has(key))
			throw new CommandConfigError({
				message: 'Unknown command spec field ' + key,
				details: { field: key },
			})
	}
	const { context, errors, ...contract } = Object.fromEntries(entries) as typeof options
	const description = validateStaticCommandText(contract.description, 'description', 4_000)
	const title =
		contract.title === undefined
			? undefined
			: validateStaticCommandText(contract.title, 'title', 256)
	const keywords =
		contract.keywords === undefined ? undefined : deepFreeze(commandKeywords(contract.keywords))
	for (const key of ['input', 'output'] as const) {
		if (!Object.hasOwn(contract, key) || !contract[key] || typeof contract[key] !== 'object')
			throw new CommandConfigError({
				message: 'Command specs require an explicit ' + key + ' schema',
				details: { field: key },
			})
	}
	const fields = compileContextFields(context)
	const errorClasses = captureDomainErrors(errors)?.classes
	const spec = Object.freeze({
		...(title !== undefined && { title }),
		description,
		...(keywords !== undefined && { keywords }),
		input: snapshotSchema(contract.input, 'input'),
		output: snapshotSchema(contract.output, 'output'),
		...deepFreeze(commandMetadata(contract, true)),
		...(context !== undefined && { context: Object.freeze(Object.fromEntries(fields)) }),
		...(errorClasses !== undefined && { errors: errorClasses }),
	}) as unknown as CommandSpec<I, O, C, InstanceType<Errors[number]>>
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

function createDefinition(
	ownerDefinition: PluginDefinitionAddress,
	name: string,
	spec: AnyCommandSpec,
): AnyCommandDef {
	let compiled: ReturnType<typeof prepareCommandSpec> | undefined
	const definition = Object.freeze({
		...spec,
		name,
		definition: ownerDefinition,
	}) as unknown as AnyCommandDef
	definitions.set(definition, {
		definition: ownerDefinition,
		name,
		spec,
		plan: () => (compiled ??= prepareCommandSpec(name, spec)),
	})
	return definition
}

/** Attach a reusable tree to a Plugin reference. Each leaf is addressed by its dotted path. */
export function definePluginCommands<Owner extends BasePlugin, const Tree extends CommandSpecTree>(
	owner: PluginRef<Owner>,
	tree: Tree,
): CommandGroup<Definitions<Tree>> {
	if (!isPluginRef(owner))
		throw new CommandConfigError({
			message: 'Expected a PluginRef from definePluginRef<Plugin>() that owns these commands',
		})
	const ownerDefinition = owner.definitionAddress()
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
				? createDefinition(ownerDefinition, path.join('.'), value)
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

/** Resolve localized presentation text for a static command definition without acquiring a provider. */
export function presentCommand(definition: AnyCommandDef, locale?: string): CommandPresentation {
	const metadata = readCommandDefinition(definition)
	if (!metadata) throw new CommandConfigError({ message: 'Expected a static command definition' })
	return metadata.plan().present(locale)
}

export function readCommandDefinition(definition: unknown): DefinitionMetadata | undefined {
	return definitions.get(definition as object)
}

export function isCommandGroup(value: unknown): value is CommandGroup {
	return groups.has(value as object)
}
