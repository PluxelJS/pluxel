import {
	JsonTypeBuilder,
	Kind,
	PatternStringExact,
	TransformKind,
	type TSchema,
} from '@sinclair/typebox'
import { TypeCompiler, type TypeCheck } from '@sinclair/typebox/compiler'
import type { ValueError } from '@sinclair/typebox/errors'
import { Value } from '@sinclair/typebox/value'
import { deepFreeze } from './internal/freeze'
import { assertCommandWireSchema } from './wire-schema'
import {
	assertJsonValue,
	cloneJsonValue,
	JsonValueError,
	markStrictJsonSnapshot,
} from './internal/json'
import {
	issue,
	type CommandInfer,
	type CommandSchema,
	type CommandValidationIssue,
	type CommandWire,
} from './types'
import {
	normalizeRepeatedSchemaIds,
	schemaPointer,
	visitSchema,
	type JsonSchema,
} from './schema-references'

/** TypeBox constructors for the command wire vocabulary and local input codecs. */
export const Type: Pick<
	JsonTypeBuilder,
	| 'Any'
	| 'Array'
	| 'Boolean'
	| 'Composite'
	| 'Enum'
	| 'Exclude'
	| 'Extract'
	| 'Integer'
	| 'KeyOf'
	| 'Literal'
	| 'Module'
	| 'Null'
	| 'Number'
	| 'Object'
	| 'Omit'
	| 'Optional'
	| 'Partial'
	| 'Pick'
	| 'Readonly'
	| 'ReadonlyOptional'
	| 'Record'
	| 'Recursive'
	| 'Ref'
	| 'Required'
	| 'String'
	| 'Transform'
	| 'Union'
	| 'Unknown'
> = new JsonTypeBuilder()
const compiledSchemaCache = new WeakMap<object, CompiledSchema<any>>()

export class SchemaDefaultError extends TypeError {
	override readonly name = 'SchemaDefaultError'
	readonly code = 'schema_default'
	readonly path: Array<string | number>

	constructor(path: Array<string | number>, reason: string) {
		super(`Default at ${formatSchemaPath(path)} does not satisfy its schema: ${reason}`)
		this.path = path
	}
}

export class SchemaReferenceError extends TypeError {
	override readonly name = 'SchemaReferenceError'
	readonly code = 'schema_reference'
	readonly reference: string

	constructor(reference: string) {
		super(
			`Schema reference ${JSON.stringify(reference)} is not embedded in the command schema; use Type.Module().Import() for a self-contained reference`,
		)
		this.reference = reference
	}
}

export class SchemaCompilationError extends Error {
	override readonly name = 'SchemaCompilationError'
	readonly code = 'schema_compilation'
	constructor(cause: unknown) {
		super('Schema could not be compiled', { cause })
	}
}

function normalizeStrictObjects<T>(
	value: T,
	literalChecks: (() => void)[],
	ancestors = new WeakSet<object>(),
): T {
	if (!value || typeof value !== 'object') return value
	if (ancestors.has(value)) throw new TypeError('Cyclic schema object; use a recursive $ref')
	ancestors.add(value)
	try {
		if (Array.isArray(value))
			return value.map((entry) => normalizeStrictObjects(entry, literalChecks, ancestors)) as T
		return normalizeObject(value, literalChecks, ancestors)
	} finally {
		ancestors.delete(value)
	}
}

function normalizeObject<T>(
	value: T,
	literalChecks: (() => void)[],
	ancestors: WeakSet<object>,
): T {
	const output = Object.create(Object.getPrototypeOf(value))
	const current = value as Record<PropertyKey, unknown>
	for (const key of Reflect.ownKeys(current)) {
		const descriptor = Object.getOwnPropertyDescriptor(current, key)
		if (!descriptor) continue
		if ('value' in descriptor) {
			descriptor.value = normalizeStrictObjects(descriptor.value, literalChecks, ancestors)
			descriptor.writable = true
			descriptor.configurable = true
		}
		Object.defineProperty(output, key, descriptor)
	}
	const normalized = output as Record<PropertyKey, unknown>
	const patterns = normalized.patternProperties as Record<string, unknown> | undefined
	if (
		normalized[Kind] === 'Record' &&
		patterns &&
		Object.hasOwn(patterns, PatternStringExact) &&
		Object.keys(patterns).length === 1
	) {
		normalized[Kind] = 'Object'
		normalized.properties = {}
		normalized.additionalProperties = patterns[PatternStringExact]
		delete normalized.patternProperties
	}
	if (
		normalized[Kind] === 'Object' &&
		normalized.type === 'object' &&
		normalized.properties &&
		typeof normalized.properties === 'object' &&
		normalized.additionalProperties === undefined
	) {
		normalized.additionalProperties = false
	}
	// TypeBox checks its kind-specific keywords. Preserve scalar enum/const assertions supplied
	// as schema options by intersecting the execution plan with the corresponding literal union.
	if (
		['String', 'Number', 'Integer', 'Boolean', 'Null', 'Any', 'Unknown'].includes(
			normalized[Kind] as string,
		)
	) {
		const choices = Array.isArray(normalized.enum)
			? normalized.enum
			: Object.hasOwn(normalized, 'const')
				? [normalized.const]
				: undefined
		if (
			choices?.every(
				(choice) => choice === null || ['string', 'number', 'boolean'].includes(typeof choice),
			)
		) {
			literalChecks.push(() => {
				const base = { ...output }
				delete base.$id
				delete base[TransformKind]
				const literals = choices.map((choice) =>
					choice === null ? Type.Null() : Type.Literal(choice as string | number | boolean),
				)
				delete normalized.type
				normalized[Kind] = 'Intersect'
				normalized.allOf = [base, Type.Union(literals)]
			})
		}
	}
	return output
}

function decodeJsonPointerToken(value: string): string {
	return value.replaceAll('~1', '/').replaceAll('~0', '~')
}

function pathFromJsonPointer(raw: string): Array<string | number> | undefined {
	if (!raw) return undefined
	const output = raw
		.slice(1)
		.split('/')
		.map(decodeJsonPointerToken)
		.map((token) =>
			/^(0|[1-9]\d*)$/.test(token) && Number.isSafeInteger(Number(token)) ? Number(token) : token,
		)
	return output.length > 0 ? output : undefined
}

function issuesFromTypeBoxErrors(errors: Iterable<ValueError>): CommandValidationIssue[] {
	const output: CommandValidationIssue[] = []
	for (const current of errors) {
		const path = pathFromJsonPointer(current.path)
		output.push(
			issue(current.message?.trim() || 'Invalid value', {
				...(path ? { path } : {}),
				code: 'schema_validation',
			}),
		)
	}
	return output.length > 0 ? output : [issue('Invalid value')]
}

function assertValidDefaults(schema: CommandSchema, references: TSchema[]): void {
	const seen = new WeakSet<object>()
	visit(schema, [])

	function visit(value: unknown, path: Array<string | number>): void {
		if (!value || typeof value !== 'object' || seen.has(value)) return
		seen.add(value)
		const current = value as Record<PropertyKey, unknown>
		if (typeof current[Kind] === 'string' && Object.hasOwn(current, 'default')) {
			const candidate = current.default
			if (!Value.Check(current as unknown as TSchema, references, candidate)) {
				const reason = Value.Errors(current as unknown as TSchema, references, candidate).First()
					?.message
				throw new SchemaDefaultError(path, reason?.trim() || 'Invalid value')
			}
		}
		if (Array.isArray(value)) {
			for (const [index, entry] of value.entries()) visit(entry, [...path, index])
			return
		}
		for (const [key, entry] of Object.entries(value)) visit(entry, [...path, key])
	}
}

function collectSchemaReferences(schema: CommandSchema): TSchema[] {
	const references: TSchema[] = []
	const pointers = new Set<string>()
	visitSchema(schema, (node) => {
		const current = node as TSchema
		if (typeof current[Kind] !== 'string') return
		if (typeof current.$id === 'string') references.push(current)
		if (typeof current.$ref === 'string' && current.$ref.startsWith('#')) pointers.add(current.$ref)
	})
	if (pointers.size === 0) return references
	// TypeBox resolves by ID. Give a referenced JSON Pointer a private alias in the execution
	// plan so public schemas keep their authored IDs and remain self contained.
	const targets = new Map<string, TSchema>()
	visitSchema(schema, (node, path) => {
		const current = node as TSchema
		if (typeof current[Kind] === 'string') targets.set(schemaPointer(path), current)
	})
	for (const path of pointers) {
		const target = targets.get(path)
		if (!target) throw new SchemaReferenceError(path)
		references.push({ ...target, $id: path })
	}
	return references
}

function formatSchemaPath(path: readonly (string | number)[]): string {
	if (path.length === 0) return '$'
	return `$${path
		.map((part) =>
			typeof part === 'number' || /^[A-Za-z_$][\w$]*$/.test(part)
				? typeof part === 'number'
					? `[${part}]`
					: `.${part}`
				: `[${JSON.stringify(part)}]`,
		)
		.join('')}`
}

const jsonSchemaTypes = new Set([
	'null',
	'boolean',
	'object',
	'array',
	'number',
	'string',
	'integer',
])
const javascriptOnlyKinds = new Set([
	'Argument',
	'AsyncIterator',
	'BigInt',
	'Constructor',
	'Date',
	'Function',
	'Iterator',
	'Promise',
	'RegExp',
	'Symbol',
	'Uint8Array',
	'Undefined',
	'Void',
])

function assertPortableSchema(schema: CommandSchema, references: TSchema[]): void {
	const seen = new WeakSet<object>()
	const embeddedIds = new Set(references.map((reference) => reference.$id!))
	visit(schema, '$')

	function visit(value: unknown, path: string): void {
		if (!value || typeof value !== 'object') return
		if (seen.has(value)) return
		seen.add(value)
		const current = value as Record<PropertyKey, unknown>
		const kind = current[Kind]
		if (
			typeof kind === 'string' &&
			typeof current.$ref === 'string' &&
			!embeddedIds.has(current.$ref)
		) {
			throw new SchemaReferenceError(current.$ref)
		}
		if (typeof kind === 'string' && javascriptOnlyKinds.has(kind)) {
			throw new TypeError(`${kind} schema at ${path} is not JSON-compatible`)
		}
		if (typeof kind === 'string' && current.type !== undefined) {
			const types = Array.isArray(current.type) ? current.type : [current.type]
			if (!types.every((type) => typeof type === 'string' && jsonSchemaTypes.has(type))) {
				throw new TypeError(`Schema at ${path} uses a non-JSON type`)
			}
		}
		if (Array.isArray(value)) {
			for (const [index, entry] of value.entries()) visit(entry, `${path}[${index}]`)
			return
		}
		for (const [key, entry] of Object.entries(value)) visit(entry, `${path}.${key}`)
	}
}

function jsonSchemaClone(value: Record<string, unknown>): Record<string, unknown> {
	return cloneJsonValue(value, { ignoreSymbols: true }) as Record<string, unknown>
}

export type JsonValidationResult<T> =
	| { ok: true; value: T }
	| { ok: false; issues: CommandValidationIssue[] }
export type JsonValidator<T> = (value: unknown) => JsonValidationResult<T>

export type CompiledSchema<S extends CommandSchema> = {
	readonly jsonSchema: Readonly<Record<string, unknown>>
	/** Clone strict JSON, apply declared defaults, then validate the wire input. */
	readonly validateInput: JsonValidator<CommandWire<S>>
	/** Clone strict JSON and validate exactly what the handler encoded. */
	readonly validateOutput: JsonValidator<CommandWire<S>>
	readonly decode: (value: CommandWire<S>) => CommandInfer<S>
}

export function compileSchema<S extends CommandSchema>(
	schema: S,
	wire?: { readonly command: string; readonly field: 'input' | 'output' },
): CompiledSchema<S> {
	const checkWire = (jsonSchema: Readonly<JsonSchema>) => {
		if (wire) assertCommandWireSchema(jsonSchema, wire.command, wire.field)
	}
	const cached = compiledSchemaCache.get(schema as object) as CompiledSchema<S> | undefined
	if (cached) {
		checkWire(cached.jsonSchema)
		return cached
	}
	const literalChecks: (() => void)[] = []
	const normalized = normalizeStrictObjects(schema, literalChecks) as S
	const jsonSchema = jsonSchemaClone(normalized)
	normalizeRepeatedSchemaIds(jsonSchema)
	checkWire(jsonSchema)
	markStrictJsonSnapshot(deepFreeze(jsonSchema))
	for (const apply of literalChecks) apply()
	const references = collectSchemaReferences(normalized)
	assertPortableSchema(normalized, references)
	assertValidDefaults(normalized, references)
	let compiled: TypeCheck<S> | undefined
	try {
		compiled = TypeCompiler.Compile(normalized, references)
	} catch (error) {
		// Runtimes such as workerd can disable function construction.
		if (!(error instanceof EvalError)) throw new SchemaCompilationError(error)
	}
	const check = (value: unknown) =>
		compiled ? compiled.Check(value) : Value.Check(normalized, references, value)
	const transformed = hasTransform(normalized)
	const validate = (value: unknown, defaults: boolean): JsonValidationResult<CommandWire<S>> => {
		let candidate: unknown
		try {
			candidate = cloneJsonValue(value)
			if (defaults) {
				candidate = Value.Default(normalized, references, candidate)
				assertJsonValue(candidate)
			}
		} catch (error) {
			return { ok: false, issues: [jsonValueIssue(error)] }
		}
		return check(candidate)
			? { ok: true, value: candidate as CommandWire<S> }
			: {
					ok: false,
					issues: issuesFromTypeBoxErrors(Value.Errors(normalized, references, candidate)),
				}
	}
	const output: CompiledSchema<S> = Object.freeze({
		jsonSchema,
		validateInput: (value) => validate(value, true),
		validateOutput: (value) => validate(value, false),
		decode: transformed
			? (value) => (compiled ? compiled.Decode(value) : Value.Decode(normalized, references, value))
			: (value) => value as unknown as CommandInfer<S>,
	})
	compiledSchemaCache.set(schema as object, output as CompiledSchema<any>)
	return output
}

/** Rebuild a validation plan from the published JSON vocabulary without author-side codecs. */
export function compileWireSchema(schema: Readonly<JsonSchema>): CompiledSchema<CommandSchema> {
	const json = jsonSchemaClone(schema)
	const typeKinds = {
		object: 'Object',
		array: 'Array',
		number: 'Number',
		integer: 'Integer',
		string: 'String',
		boolean: 'Boolean',
		null: 'Null',
	} as const
	visitSchema(json, (node) => {
		// Application formats are owned by the server's TypeBox registry.
		delete node.format
		const type = node.type as keyof typeof typeKinds | undefined
		const kind =
			typeof node.$ref === 'string'
				? 'Ref'
				: Array.isArray(node.anyOf)
					? 'Union'
					: type
						? typeKinds[type]
						: 'Unknown'
		if (kind === 'Object') {
			node.properties ??= {}
			node.additionalProperties ??= true
		}
		if (kind === 'Array') node.items ??= {}
		Object.defineProperty(node, Kind, { value: kind, enumerable: true, configurable: true })
	})
	return compileSchema(json as CommandSchema)
}

function jsonValueIssue(error: unknown): CommandValidationIssue {
	return issue(
		error instanceof JsonValueError ? error.message : 'Value could not be read as JSON',
		{
			...(error instanceof JsonValueError && error.path.length > 0 ? { path: error.path } : {}),
			code: 'non_json_value',
			...(error instanceof JsonValueError ? { meta: { reason: error.reason } } : {}),
		},
	)
}

function hasTransform(value: unknown, seen = new WeakSet<object>()): boolean {
	if (!value || typeof value !== 'object') return false
	if (seen.has(value)) return false
	seen.add(value)
	const current = value as Record<PropertyKey, unknown>
	if (current[TransformKind] !== undefined) return true
	if (Array.isArray(value)) return value.some((entry) => hasTransform(entry, seen))
	return Object.values(value).some((entry) => hasTransform(entry, seen))
}
