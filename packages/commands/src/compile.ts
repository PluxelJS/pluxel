import { compileMount } from './argv/compile'
import { deepFreeze } from './internal/freeze'
import { assertJsonValue, cloneJsonValue, markStrictJsonSnapshot } from './internal/json'
import { compileSchema, type CompiledSchema } from './schema'
import { schemaReferences } from './schema-references'
import { commandAnnotations } from './internal/annotations'
import { CommandConfigError } from './failures'
import type {
	CommandDescriptor,
	CommandSchema,
	DefineCommandConfig,
	CommandObjectSchema,
} from './types'

const commandNamePattern = /^[A-Za-z0-9_.-]{1,128}$/

export type CompiledCommand<SIn extends CommandObjectSchema> = {
	readonly descriptor: CommandDescriptor
	readonly input: CompiledSchema<SIn>
}

export function compileCommand<SIn extends CommandObjectSchema>(
	config: Omit<DefineCommandConfig<SIn, unknown>, 'execute'>,
	published = false,
): CompiledCommand<SIn> {
	if (typeof config.name !== 'string' || !commandNamePattern.test(config.name)) {
		throw configError(
			'Command name must contain 1-128 letters, digits, dots, underscores, or hyphens',
			'name',
		)
	}
	const description = commandDescription(config.description)
	const fields = Object.keys(config)
	for (const field of fields) {
		if (!['name', 'description', 'input', 'cli', 'annotations'].includes(field)) {
			throw configError(`Unknown command definition field "${field}"`, field)
		}
	}
	const input = compileCommandSchema(config.input, config.name, 'input', published)
	const chain = schemaReferences(input.jsonSchema).chain(input.jsonSchema)
	if (chain.at(-1)?.type !== 'object')
		throw configError('Command input must be an object schema', 'input')
	const examples = chain.find((schema) => Object.hasOwn(schema, 'examples'))?.examples
	if (examples !== undefined) {
		if (!Array.isArray(examples))
			throw configError('Command input examples must be an array', 'input')
		for (const [index, example] of examples.entries()) {
			const checked = input.validateOutput(example)
			if (checked.ok !== true) {
				throw configError(
					`Command input example ${index + 1} is invalid: ${checked.issues.map((issue) => issue.message).join('; ')}`,
					'input',
				)
			}
		}
	}
	const descriptor = {
		name: config.name,
		description,
		inputSchema: input.jsonSchema,
		...commandMetadata(config),
	}
	assertJsonValue(descriptor)
	const captured = markStrictJsonSnapshot(deepFreeze(descriptor))
	if (captured.cli !== undefined) compileMount(captured)
	return Object.freeze({ descriptor: captured, input })
}

export function compileCommandSchema<S extends CommandSchema>(
	schema: S,
	command: string,
	field: 'input' | 'output',
	published: boolean,
): CompiledSchema<S> {
	try {
		return compileSchema(schema, published ? { command, field } : undefined)
	} catch (cause) {
		if (CommandConfigError.is(cause)) throw cause
		const reason = cause instanceof Error ? cause.message : String(cause)
		throw new CommandConfigError({
			message: `Command "${command}" ${field} schema could not be compiled: ${reason}`,
			details: { command, field },
			cause,
		})
	}
}

type CommandMetadata = Pick<CommandDescriptor, 'cli' | 'annotations'>

export function commandMetadata({ cli, annotations }: CommandMetadata): CommandMetadata {
	let field = 'cli'
	try {
		const binding =
			cli === undefined ? undefined : (cloneJsonValue(cli) as NonNullable<CommandMetadata['cli']>)
		field = 'annotations'
		return {
			...(binding !== undefined && { cli: binding }),
			...(annotations !== undefined && { annotations: commandAnnotations(annotations) }),
		}
	} catch (cause) {
		const reason = cause instanceof Error ? cause.message : String(cause)
		throw new CommandConfigError({
			message: 'Invalid command ' + field + ': ' + reason,
			details: { field },
			cause,
		})
	}
}

export function commandDescription(value: unknown): string {
	const description = typeof value === 'string' ? value.trim() : ''
	if (!description || description.length > 4_000) {
		throw configError('Command description must contain 1-4000 characters', 'description')
	}
	return description
}

function configError(message: string, field: string): CommandConfigError {
	return new CommandConfigError({
		message,
		details: { field },
	})
}
