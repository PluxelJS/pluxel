import { compileMount } from './argv/compile'
import { deepFreeze } from './internal/freeze'
import { assertJsonValue, cloneJsonValue, markStrictJsonSnapshot } from './internal/json'
import { compileSchema, type CompiledSchema } from './schema'
import { schemaReferences } from './schema-references'
import { commandAnnotations } from './internal/annotations'
import { CommandConfigError } from './failures'
import type {
	CommandDescriptor,
	CommandPresentation,
	CommandSchema,
	DefineCommandConfig,
	CommandObjectSchema,
	Text,
} from './types'

const commandNamePattern = /^[A-Za-z0-9_.-]{1,128}$/
const allowedDefinitionFields = new Set([
	'name',
	'title',
	'description',
	'keywords',
	'input',
	'cli',
	'annotations',
])

export type CompiledCommand<SIn extends CommandObjectSchema> = {
	readonly descriptor: CommandDescriptor
	readonly input: CompiledSchema<SIn>
	readonly present: (locale?: string) => CommandPresentation
}

function observeThenable(value: unknown): void {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return
	const then = (value as { then?: unknown }).then
	if (typeof then !== 'function') return
	void new Promise((resolve, reject) => {
		Reflect.apply(then, value, [resolve, reject])
	}).catch(() => {})
}

/** Synchronously resolve a static string or locale-aware Text function. */
export function resolveText(value: Text, locale?: string): string {
	if (locale !== undefined && typeof locale !== 'string') {
		throw new TypeError('Expected locale to be a string')
	}
	if (typeof value === 'string') return value
	if (typeof value !== 'function') {
		throw new TypeError('Expected text to be a string or locale resolver function')
	}
	let resolved: unknown
	try {
		resolved = value(locale)
	} catch (cause) {
		const reason = cause instanceof Error ? cause.message : String(cause)
		throw new TypeError(`Text resolver failed: ${reason}`, { cause })
	}
	if (typeof resolved !== 'string') {
		observeThenable(resolved)
		throw new TypeError('Text resolver must synchronously return a string')
	}
	return resolved
}

function presentCommandText(
	value: Text,
	locale: string | undefined,
	field: 'title' | 'description',
	maxLength: number,
): string {
	const resolved = resolveText(value, locale).trim()
	if (!resolved || resolved.length > maxLength) {
		throw new TypeError(`Command ${field} must contain 1-${maxLength} characters`)
	}
	return resolved
}

export function createCommandPresenter(
	rawTitle: Text | undefined,
	rawDescription: Text,
	compiledTitle: string | undefined,
	compiledDescription: string,
): (locale?: string) => CommandPresentation {
	const staticPresentation: CommandPresentation | undefined =
		typeof rawTitle !== 'function' && typeof rawDescription !== 'function'
			? Object.freeze(
					compiledTitle === undefined
						? { description: compiledDescription }
						: { title: compiledTitle, description: compiledDescription },
				)
			: undefined
	return (locale?: string): CommandPresentation => {
		if (staticPresentation !== undefined) {
			if (locale !== undefined && typeof locale !== 'string') {
				throw new TypeError('Expected locale to be a string')
			}
			return staticPresentation
		}
		const description = presentCommandText(rawDescription, locale, 'description', 4_000)
		const title =
			rawTitle === undefined ? undefined : presentCommandText(rawTitle, locale, 'title', 256)
		return Object.freeze(title === undefined ? { description } : { title, description })
	}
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
	for (const field of Object.keys(config)) {
		if (!allowedDefinitionFields.has(field)) {
			throw configError(`Unknown command definition field "${field}"`, field)
		}
	}
	const rawTitle = config.title
	const rawDescription = config.description
	const description = commandDescription(rawDescription)
	const title = rawTitle === undefined ? undefined : commandTitle(rawTitle)
	const keywords = config.keywords === undefined ? undefined : commandKeywords(config.keywords)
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
		...(title !== undefined && { title }),
		description,
		...(keywords !== undefined && { keywords }),
		inputSchema: input.jsonSchema,
		...commandMetadata(config, published),
	}
	assertJsonValue(descriptor)
	const captured = markStrictJsonSnapshot(deepFreeze(descriptor))
	if (captured.cli !== undefined) compileMount(captured)
	const present = createCommandPresenter(rawTitle, rawDescription, title, description)
	return Object.freeze({ descriptor: captured, input, present })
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

export function commandMetadata(
	{ cli, annotations }: CommandMetadata,
	published = false,
): CommandMetadata {
	let field = 'cli'
	try {
		const binding =
			cli === undefined ? undefined : (cloneJsonValue(cli) as NonNullable<CommandMetadata['cli']>)
		field = 'annotations'
		if (published && annotations === undefined) {
			throw new TypeError('Published commands require annotations with effect')
		}
		return {
			...(binding !== undefined && { cli: binding }),
			...(annotations !== undefined && { annotations: commandAnnotations(annotations, published) }),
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

export function commandDescription(value: unknown, locale = 'en'): string {
	return resolveBoundedText(value, locale, 'description', 4_000)
}

export function commandTitle(value: unknown, locale = 'en'): string {
	return resolveBoundedText(value, locale, 'title', 256)
}

export function validateStaticCommandText(
	value: unknown,
	field: 'title' | 'description',
	maxLength: number,
): Text {
	if (typeof value === 'function') return value as Text
	if (typeof value !== 'string') {
		throw configError(`Command ${field} must contain 1-${maxLength} characters`, field)
	}
	const trimmed = value.trim()
	if (!trimmed || trimmed.length > maxLength) {
		throw configError(`Command ${field} must contain 1-${maxLength} characters`, field)
	}
	return trimmed
}

export function normalizeCommandKeywords(value: unknown): readonly string[] {
	const candidate = cloneJsonValue(value)
	if (!Array.isArray(candidate) || candidate.length === 0 || candidate.length > 32) {
		throw new TypeError('Command keywords must be an array of 1-32 non-empty strings')
	}
	const seen = new Set<string>()
	const keywords: string[] = []
	for (const entry of candidate) {
		if (typeof entry !== 'string') {
			throw new TypeError('Command keywords must be non-empty strings of at most 128 characters')
		}
		const normalized = entry.trim().replaceAll(/\s+/gu, ' ')
		if (!normalized || normalized.length > 128) {
			throw new TypeError('Command keywords must be non-empty strings of at most 128 characters')
		}
		const key = normalized.toLowerCase()
		if (seen.has(key)) continue
		seen.add(key)
		keywords.push(normalized)
	}
	return keywords
}

export function commandKeywords(value: unknown): readonly string[] {
	try {
		return normalizeCommandKeywords(value)
	} catch (cause) {
		const reason = cause instanceof Error ? cause.message : String(cause)
		throw new CommandConfigError({
			message: 'Invalid command keywords: ' + reason,
			details: { field: 'keywords' },
			cause,
		})
	}
}

/** Wire metadata is already canonical so stored keywords match normalized search phrases. */
export function assertCommandKeywords(value: unknown, path: string): void {
	if (value === undefined) return
	const normalized = normalizeCommandKeywords(value)
	if (
		!Array.isArray(value) ||
		value.length !== normalized.length ||
		normalized.some((item, index) => item !== value[index])
	) {
		throw new TypeError(`Expected normalized unique keywords at ${path}.keywords`)
	}
}

function resolveBoundedText(
	value: unknown,
	locale: string,
	field: 'title' | 'description',
	maxLength: number,
): string {
	let resolved: string
	try {
		resolved = resolveText(value as Text, locale).trim()
	} catch (cause) {
		const reason = cause instanceof Error ? cause.message : String(cause)
		throw new CommandConfigError({
			message: `Invalid command ${field}: ${reason}`,
			details: { field },
			cause,
		})
	}
	if (!resolved || resolved.length > maxLength) {
		throw configError(`Command ${field} must contain 1-${maxLength} characters`, field)
	}
	return resolved
}

function configError(message: string, field: string): CommandConfigError {
	return new CommandConfigError({
		message,
		details: { field },
	})
}
