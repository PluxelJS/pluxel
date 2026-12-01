import { cloneJsonValue } from '../internal/json'
import { deepFreeze } from '../internal/freeze'
import {
	CommandError,
	type AnyCommand,
	type CommandDescriptor,
	type CommandContext,
} from '../types'
import type {
	ArgvBinding,
	ArgvCommandDescriptor,
	ArgvMountOptions,
	ArgvOptionBinding,
	ArgvParameterDescriptor,
	ArgvPositionalBinding,
	ArgvTailConfig,
	ArgvValueType,
} from './types'

export type CompiledParameter = ArgvParameterDescriptor & {
	optionNames: readonly string[]
	schema: Record<string, unknown>
}

export type CompiledEntry<Ctx extends CommandContext> = CompiledLayout & {
	command: AnyCommand<Ctx>
}

export type CompiledLayout = {
	descriptor: ArgvCommandDescriptor
	tokenizedRoutes: readonly (readonly string[])[]
	optionAliases: ReadonlyMap<string, CompiledParameter>
	positionals: readonly CompiledParameter[]
	tail?: ArgvTailConfig<any>
}

const routeTokenPattern = /^[a-zA-Z0-9._-]+$/
const parameterNamePattern = /^[a-z0-9][a-z0-9_-]*$/i

export function compileMount<I>(
	command: CommandDescriptor,
	overrides?: ArgvMountOptions<I>,
	absolutePath?: readonly [string, string],
): CompiledLayout {
	const mount = overrides === undefined ? {} : (cloneJsonValue(overrides) as ArgvMountOptions<I>)
	checkFields(command.name, 'overrides', mount, ['routes', 'description', 'cli'])
	if (mount.cli !== undefined)
		checkFields(command.name, 'overrides.cli', mount.cli, ['options', 'positionals', 'tail'])
	const cli = mount.cli ?? command.cli
	const routes = mount.routes !== undefined ? mount.routes : command.cli?.routes
	return compileLayout<any>(
		command,
		{ ...cli, ...(routes === undefined ? {} : { routes }) },
		mount.description,
		absolutePath,
	)
}

// Public RPC names are complete argv tokens, including names that require shell quoting.
function shellWord(word: string): string {
	return /^[A-Za-z0-9_.-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'"
}

export function compileLayout<I>(
	command: CommandDescriptor,
	binding: ArgvBinding<I>,
	description = command.description,
	absolutePath?: readonly [string, string],
): CompiledLayout {
	checkFields(command.name, 'cli', binding, ['routes', 'options', 'positionals', 'tail'])
	if (typeof description !== 'string' || !description.trim() || description.length > 4000)
		throw configError(
			'Expected a nonempty command description of at most 4000 characters',
			command.name,
			'description',
		)
	if (binding.positionals !== undefined && !Array.isArray(binding.positionals))
		throw configError('Expected an array of positional fields', command.name, 'positionals')
	if (binding.options !== undefined) checkFields(command.name, 'options', binding.options)
	if (binding.tail !== undefined) {
		checkFields(command.name, 'tail', binding.tail, ['mode', 'key', 'placeholder'])
		if (
			!['json', 'text'].includes(binding.tail.mode) ||
			typeof binding.tail.key !== 'string' ||
			!binding.tail.key ||
			(binding.tail.placeholder !== undefined && typeof binding.tail.placeholder !== 'string')
		)
			throw configError('Invalid argv tail binding', command.name, 'tail')
	}
	const schema = command.inputSchema
	if (schema.type !== 'object' || !schema.properties || typeof schema.properties !== 'object') {
		throw configError(
			`Command "${command.name}" requires an object input schema for argv binding`,
			command.name,
			'input',
			'non_object_input',
		)
	}
	const properties = schema.properties as Record<string, unknown>
	const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : [])
	const routes = absolutePath
		? [absolutePath.map(shellWord).join(' ')]
		: normalizeRoutes(command.name, binding.routes === undefined ? [command.name] : binding.routes)
	const positionals: CompiledParameter[] = []
	const positionalKeys = new Set<string>()
	for (const raw of binding.positionals ?? []) {
		if (typeof raw !== 'string')
			checkFields(command.name, 'positionals', raw, ['key', 'format', 'name'])
		const value = normalizePositional(raw)
		assertProperty(command.name, properties, value.key, 'positionals')
		if (positionalKeys.has(value.key)) {
			throw configError(
				`Positional "${value.key}" is declared more than once`,
				command.name,
				'positionals',
				'duplicate_positional',
			)
		}
		positionalKeys.add(value.key)
		positionals.push(
			compileParameter(
				command.name,
				value.key,
				properties[value.key] as Record<string, unknown>,
				required.has(value.key),
				'positional',
				{ name: value.name ?? value.key, format: value.format },
			),
		)
	}
	const tailKey = binding.tail ? String(binding.tail.key) : undefined
	if (tailKey) {
		assertProperty(command.name, properties, tailKey, 'tail')
		if (positionalKeys.has(tailKey)) {
			throw configError(
				`Tail key "${tailKey}" is also positional`,
				command.name,
				'tail',
				'tail_conflict',
			)
		}
		if (
			binding.tail?.mode === 'text' &&
			schemaType(properties[tailKey] as Record<string, unknown>) !== 'string'
		) {
			throw configError(
				`Text tail "${tailKey}" must use a string input schema`,
				command.name,
				'tail',
				'text_tail_requires_string',
			)
		}
	}
	for (const key of Object.keys(binding.options ?? {})) {
		checkFields(command.name, 'options', binding.options![key as keyof I & string], [
			'name',
			'aliases',
			'description',
			'format',
		])
		assertProperty(command.name, properties, key, 'options')
		if (positionalKeys.has(key)) {
			throw configError(
				`Option override "${key}" is also positional`,
				command.name,
				'options',
				'option_conflict',
			)
		}
		if (key === tailKey) {
			throw configError(
				`Option override "${key}" is also the tail field`,
				command.name,
				'options',
				'option_conflict',
			)
		}
	}
	const options: CompiledParameter[] = []
	for (const [key, rawSchema] of Object.entries(properties)) {
		if (positionalKeys.has(key) || key === tailKey) continue
		options.push(
			compileParameter(
				command.name,
				key,
				rawSchema as Record<string, unknown>,
				required.has(key),
				'option',
				binding.options && Object.hasOwn(binding.options, key)
					? binding.options[key as keyof I & string]
					: undefined,
			),
		)
	}
	const aliases = new Map<string, CompiledParameter>()
	for (const parameter of options) {
		for (const alias of parameter.optionNames) {
			const normalized = normalizeParameterName(alias)
			const existing = aliases.get(normalized)
			if (existing && existing.key !== parameter.key) {
				throw configError(
					`Parameter alias "${alias}" conflicts between "${existing.key}" and "${parameter.key}"`,
					command.name,
					'options',
					'alias_conflict',
				)
			}
			aliases.set(normalized, parameter)
		}
	}
	const parameters = [...positionals, ...options].map(publicParameter)
	const tailDescriptor = binding.tail
		? {
				mode: binding.tail.mode,
				placeholder:
					binding.tail.placeholder ?? (binding.tail.mode === 'json' ? '<json>' : '<text>'),
			}
		: undefined
	const descriptor: ArgvCommandDescriptor = deepFreeze({
		name: command.name,
		routes,
		description,
		usage: usageFor(routes[0]!, positionals, options, tailDescriptor?.placeholder),
		parameters,
		...(tailDescriptor ? { tail: tailDescriptor } : {}),
	})
	return {
		descriptor,
		tokenizedRoutes: absolutePath ? [absolutePath] : routes.map((route) => route.split(' ')),
		optionAliases: aliases,
		positionals,
		...(binding.tail ? { tail: binding.tail } : {}),
	}
}

function compileParameter(
	commandId: string,
	key: string,
	schema: Record<string, unknown>,
	required: boolean,
	kind: 'option' | 'positional',
	binding?: ArgvOptionBinding,
): CompiledParameter {
	const bindingField = kind === 'option' ? 'options' : 'positionals'
	if (
		(binding?.format !== undefined && binding.format !== 'json') ||
		(binding?.description !== undefined && typeof binding.description !== 'string') ||
		(binding?.aliases !== undefined && !Array.isArray(binding.aliases))
	)
		throw configError(`Invalid argv options for "${key}"`, commandId, bindingField)
	const name = binding?.name ?? (kind === 'option' ? kebabCase(key) : key)
	if (typeof name !== 'string' || !parameterNamePattern.test(name)) {
		throw configError(
			`Invalid argv parameter name "${name}"`,
			commandId,
			bindingField,
			'invalid_name',
		)
	}
	let type = binding?.format === 'json' ? 'json' : (schemaType(schema) ?? 'json')
	let itemType: ArgvValueType | undefined
	let itemSchema: Record<string, unknown> | undefined
	if (type === 'array') {
		itemSchema = schema.items as Record<string, unknown> | undefined
		const scalar = itemSchema && schemaType(itemSchema)
		if (scalar && scalar !== 'array') itemType = scalar
		else type = 'json'
	}
	const choices = type === 'json' ? undefined : stringChoices(itemSchema ?? schema)
	const aliases: string[] = []
	const seenAliases = new Set([normalizeParameterName(name)])
	for (const rawAlias of kind === 'option' ? (binding?.aliases ?? []) : []) {
		if (typeof rawAlias !== 'string' || !parameterNamePattern.test(rawAlias))
			throw configError(
				`Invalid alias for input field "${key}"`,
				commandId,
				bindingField,
				'invalid_alias',
			)
		const alias = rawAlias
		const normalized = normalizeParameterName(alias)
		if (seenAliases.has(normalized)) continue
		seenAliases.add(normalized)
		aliases.push(alias)
	}
	return {
		key,
		kind,
		name,
		aliases,
		optionNames: kind === 'option' ? [name, ...aliases] : [name],
		type,
		...(itemType ? { itemType } : {}),
		required,
		...(binding?.description || typeof schema.description === 'string'
			? { description: binding?.description ?? schema.description }
			: {}),
		...(choices ? { choices } : {}),
		...(Object.hasOwn(schema, 'default') ? { defaultValue: schema.default } : {}),
		schema,
	} as CompiledParameter
}

function schemaType(schema: Record<string, unknown>): ArgvValueType | 'array' | undefined {
	if (schema.type === 'string') return 'string'
	if (schema.type === 'number') return 'number'
	if (schema.type === 'integer') return 'integer'
	if (schema.type === 'boolean') return 'boolean'
	if (schema.type === 'array') return 'array'
	if (
		Array.isArray(schema.anyOf) &&
		schema.anyOf.length > 0 &&
		schema.anyOf.every(
			(item) =>
				item &&
				typeof item === 'object' &&
				!Array.isArray(item) &&
				typeof (item as Record<string, unknown>).const === 'string',
		)
	) {
		return 'string'
	}
	return undefined
}

function stringChoices(schema: Record<string, unknown>): readonly string[] | undefined {
	let values: string[] | undefined
	if (Array.isArray(schema.enum) && schema.enum.every((value) => typeof value === 'string')) {
		values = schema.enum
	} else if (typeof schema.const === 'string') {
		values = [schema.const]
	} else if (
		Array.isArray(schema.anyOf) &&
		schema.anyOf.length > 0 &&
		schema.anyOf.every(
			(value) =>
				value &&
				typeof value === 'object' &&
				!Array.isArray(value) &&
				typeof (value as Record<string, unknown>).const === 'string',
		)
	) {
		values = schema.anyOf.map((value) => (value as Record<string, unknown>).const as string)
	}
	if (!values) return undefined
	return [...new Set(values)]
}

export function normalizeRoutes(command: string, input: readonly string[]): readonly string[] {
	if (!Array.isArray(input) || input.length === 0)
		throw configError(`Command "${command}" must bind at least one route`, command, 'routes')
	const routes: string[] = []
	for (const route of input) {
		if (
			typeof route !== 'string' ||
			!route.split(' ').every((token) => routeTokenPattern.test(token))
		) {
			throw configError(`Invalid command route "${route}"`, command, 'routes', 'invalid_route')
		}
		if (routes.includes(route))
			throw configError(`Duplicate command route "${route}"`, command, 'routes', 'route_conflict')
		routes.push(route)
	}
	return routes
}

function normalizePositional<Input>(raw: ArgvPositionalBinding<Input>) {
	return typeof raw === 'string' ? { key: raw } : raw
}

function normalizeParameterName(value: string): string {
	return value.replaceAll('_', '-').toLowerCase()
}

function kebabCase(value: string): string {
	return value
		.replaceAll(/([a-z0-9])([A-Z])/g, '$1-$2')
		.replaceAll(/[_\s]+/g, '-')
		.replaceAll(/-+/g, '-')
		.toLowerCase()
}

function usageFor(
	route: string,
	positionals: readonly CompiledParameter[],
	options: readonly CompiledParameter[],
	tailPlaceholder?: string,
): string {
	const output = [route]
	for (const parameter of positionals) {
		const value = `<${parameter.name}>`
		output.push(parameter.required ? value : `[${value}]`)
	}
	for (const parameter of options) {
		const value =
			parameter.type === 'boolean'
				? `--${parameter.name}`
				: `--${parameter.name} <${parameterValueType(parameter)}>`
		output.push(parameter.required ? value : `[${value}]`)
	}
	if (tailPlaceholder) output.push(tailPlaceholder)
	return output.join(' ')
}

function publicParameter(parameter: CompiledParameter): ArgvParameterDescriptor {
	return {
		key: parameter.key,
		kind: parameter.kind,
		name: parameter.name,
		aliases: parameter.aliases,
		type: parameter.type,
		...(parameter.itemType ? { itemType: parameter.itemType } : {}),
		required: parameter.required,
		...(parameter.description ? { description: parameter.description } : {}),
		...(parameter.choices ? { choices: parameter.choices } : {}),
		...(Object.hasOwn(parameter, 'defaultValue') ? { defaultValue: parameter.defaultValue } : {}),
	}
}

function parameterValueType(parameter: CompiledParameter): ArgvValueType {
	return parameter.type === 'array' ? parameter.itemType! : parameter.type
}

function assertProperty(
	command: string,
	properties: Record<string, unknown>,
	key: string,
	field: string,
): void {
	if (!Object.hasOwn(properties, key)) {
		throw configError(`Unknown input field "${key}" in ${field}`, command, field, 'unknown_field')
	}
}

export function configError(
	message: string,
	command: string,
	field?: string,
	reason?: string,
): CommandError<'COMMAND_CONFIG'> {
	return new CommandError('COMMAND_CONFIG', 'Invalid command configuration', {
		message,
		details: { command, ...(field ? { field } : {}), ...(reason ? { reason } : {}) },
	})
}

export function checkFields(
	command: string,
	field: string,
	value: unknown,
	allowed?: readonly string[],
): void {
	if (!value || typeof value !== 'object' || Array.isArray(value))
		throw configError(`Expected an object for ${field}`, command, field)
	if (allowed)
		for (const key of Object.keys(value)) {
			if (!allowed.includes(key))
				throw configError(`Unknown argv field "${field}.${key}"`, command, field)
		}
}
