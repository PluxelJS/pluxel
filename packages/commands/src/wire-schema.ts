import { assertJsonValue, cloneJsonValue, JsonValueError } from './internal/json'
import { CommandError } from './types'
import { normalizeRepeatedSchemaIds, schemaPointer } from './schema-references'

const wireTypes = new Set(['string', 'integer', 'number', 'boolean', 'object', 'array', 'null'])
const stringKeywords = new Set([
	'$id',
	'$ref',
	'$schema',
	'$comment',
	'description',
	'title',
	'format',
	'pattern',
])
const numberKeywords = new Set(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'])
const countKeywords = new Set([
	'minLength',
	'maxLength',
	'minItems',
	'maxItems',
	'minProperties',
	'maxProperties',
])

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function scalar(value: unknown): boolean {
	return value === null || ['string', 'number', 'boolean'].includes(typeof value)
}

type JsonSchema = Record<string, unknown>
type Path = (string | number)[]
const annotations = new Set([
	'$id',
	'$defs',
	'$schema',
	'$comment',
	'description',
	'title',
	'default',
	'examples',
	'readOnly',
	'writeOnly',
	'deprecated',
])
const constraintTypes = new Map<string, readonly string[]>([
	...['format', 'pattern', 'minLength', 'maxLength'].map((k) => [k, ['string']] as const),
	...['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'].map(
		(k) => [k, ['integer', 'number']] as const,
	),
	...['items', 'minItems', 'maxItems', 'uniqueItems'].map((k) => [k, ['array']] as const),
	...['properties', 'additionalProperties', 'required', 'minProperties', 'maxProperties'].map(
		(k) => [k, ['object']] as const,
	),
])

function literalFits(value: unknown, type: unknown): boolean {
	return (
		type === undefined ||
		(value === null
			? type === 'null'
			: type === 'integer'
				? Number.isInteger(value)
				: typeof value === type)
	)
}

export function assertPublishedTypeBoxSchema(
	schema: unknown,
	command: string,
	field: 'input' | 'output',
): void {
	let json: unknown
	try {
		json = cloneJsonValue(schema, { ignoreSymbols: true })
		if (record(json)) normalizeRepeatedSchemaIds(json)
	} catch (error) {
		throw new CommandError('COMMAND_CONFIG', 'Invalid command configuration', {
			message: `Command "${command}" ${field} schema could not be read: ${error}`,
			details: { command, field, ...(error instanceof JsonValueError ? { path: error.path } : {}) },
			cause: error,
		})
	}
	assertCommandWireSchema(json, command, field)
}

/** Check the published JSON schema vocabulary and every embedded reference without evaluating plugin code. */
export function assertCommandWireSchema(
	schema: unknown,
	command: string,
	field: 'input' | 'output',
): asserts schema is Readonly<Record<string, unknown>> {
	const targets = new Map<string, JsonSchema>()
	const paths = new Map<JsonSchema, Path>()
	const complete = new Set<JsonSchema>()
	const visiting = new Set<JsonSchema>()
	const comparisons = new Map<JsonSchema, Set<JsonSchema>>()
	const fail = (path: (string | number)[], reason: string): never => {
		throw new CommandError('COMMAND_CONFIG', 'Invalid command configuration', {
			message: `Command "${command}" ${field} schema at ${JSON.stringify(path)}: ${reason}`,
			details: { command, field, path },
		})
	}
	try {
		assertJsonValue(schema)
	} catch (cause) {
		throw new CommandError('COMMAND_CONFIG', 'Invalid command configuration', {
			message: `Command "${command}" ${field} schema must be JSON: ${cause}`,
			details: { command, field },
			cause,
		})
	}
	visit(schema, [])
	for (const [node, path] of paths) checkProgress(node, path)
	for (const [node, path] of paths) {
		if (!record(node.additionalProperties) || !record(node.properties)) continue
		for (const [name, member] of Object.entries(node.properties)) {
			if (!fitsIndex(member as JsonSchema, node.additionalProperties))
				fail(
					[...path, 'properties', name],
					'field type conflicts with the additionalProperties index signature',
				)
		}
	}

	// Named properties must also fit the TypeScript string index. General dictionaries
	// and scalar dictionaries can carry named fields in the v1 wire vocabulary.
	function fitsIndex(value: JsonSchema, index: JsonSchema): boolean {
		if (value === index) return true
		if (typeof index.$ref === 'string') return fitsIndex(value, targets.get(index.$ref)!)
		if (typeof value.$ref === 'string') return fitsIndex(targets.get(value.$ref)!, index)
		if (Array.isArray(value.anyOf)) return value.anyOf.every((child) => fitsIndex(child, index))
		if (Array.isArray(index.anyOf)) return index.anyOf.some((child) => fitsIndex(value, child))
		const constants = Array.isArray(value.enum)
			? value.enum
			: Object.hasOwn(value, 'const')
				? [value.const]
				: undefined
		const choices = Array.isArray(index.enum)
			? index.enum
			: Object.hasOwn(index, 'const')
				? [index.const]
				: undefined
		if (choices) return !!constants && constants.every((item) => choices.includes(item))
		if (index.type === undefined) return true
		if (constants) return constants.every((item) => literalFits(item, index.type))
		if (index.type === 'number' && value.type === 'integer') return true
		if (value.type !== index.type) return false
		if (index.type !== 'object' && index.type !== 'array') return true
		const pending = comparisons.get(value) ?? new Set<JsonSchema>()
		if (pending.has(index)) return true
		comparisons.set(value, pending)
		pending.add(index)
		try {
			if (index.type === 'array')
				return (
					!record(index.items) || fitsIndex(record(value.items) ? value.items : {}, index.items)
				)
			const fields = record(value.properties) ? value.properties : {}
			const required = new Set(Array.isArray(value.required) ? value.required : [])
			if (Array.isArray(index.required) && !index.required.every((key) => required.has(key)))
				return false
			for (const [key, target] of Object.entries(index.properties ?? {})) {
				if (Object.hasOwn(fields, key) && !fitsIndex(fields[key] as JsonSchema, target))
					return false
			}
			const extra = index.additionalProperties
			const indexFields = record(index.properties) ? index.properties : {}
			if (
				extra === false &&
				(value.additionalProperties !== false ||
					Object.keys(fields).some((key) => !Object.hasOwn(indexFields, key)))
			)
				return false
			const valueExtra = value.additionalProperties
			if (
				valueExtra !== false &&
				Object.entries(indexFields).some(
					([key, target]) =>
						!Object.hasOwn(fields, key) &&
						!fitsIndex(record(valueExtra) ? valueExtra : {}, target as JsonSchema),
				)
			)
				return false
			if (record(extra)) {
				if (!Object.values(fields).every((child) => fitsIndex(child as JsonSchema, extra)))
					return false
				if (
					value.additionalProperties !== false &&
					!fitsIndex(record(value.additionalProperties) ? value.additionalProperties : {}, extra)
				)
					return false
			}
			return true
		} finally {
			pending.delete(index)
		}
	}

	// References and unions evaluate the same JSON value. A recursive type must cross an
	// object field or array item before it visits the same schema again.
	function checkProgress(node: JsonSchema, at: Path): void {
		if (complete.has(node)) return
		if (visiting.has(node))
			return fail(at, 'recursive reference must descend into an object or array')
		visiting.add(node)
		const path = paths.get(node)!
		if (typeof node.$ref === 'string') {
			const target = targets.get(node.$ref)
			if (!target) return fail([...path, '$ref'], `unresolved schema reference "${node.$ref}"`)
			checkProgress(target, [...path, '$ref'])
		}
		if (Array.isArray(node.anyOf))
			node.anyOf.forEach((child, i) => checkProgress(child, [...path, 'anyOf', i]))
		visiting.delete(node)
		complete.add(node)
	}

	function visit(node: unknown, path: (string | number)[]): void {
		if (!record(node)) return fail(path, 'expected a schema object')
		paths.set(node, path)
		targets.set(schemaPointer(path), node)
		const shape = ['$ref', 'anyOf', 'enum', 'const'].find((key) => Object.hasOwn(node, key))
		const literal = shape === 'const' || shape === 'enum'
		for (const [key, value] of Object.entries(node)) {
			const at = [...path, key]
			if (shape && key !== shape && !annotations.has(key) && !(literal && key === 'type'))
				return fail(at, `cannot combine ${key} with ${shape}`)
			if (constraintTypes.has(key) && !constraintTypes.get(key)!.includes(node.type as string))
				return fail(at, `${key} requires type ${constraintTypes.get(key)!.join(' or ')}`)
			if (stringKeywords.has(key)) {
				if (typeof value !== 'string') return fail(at, 'expected a string')
				if (key === '$id') {
					if (!value || value.startsWith('#') || targets.has(value))
						return fail(at, 'expected a unique embedded schema ID')
					targets.set(value, node)
				}
			} else if (key === '$defs' || key === 'properties') {
				if (!record(value)) return fail(at, 'expected named schemas')
				for (const [name, child] of Object.entries(value)) visit(child, [...at, name])
			} else if (key === 'additionalProperties' || key === 'items') {
				if (key === 'items' || typeof value !== 'boolean') visit(value, at)
			} else if (key === 'anyOf') {
				if (!Array.isArray(value) || value.length === 0)
					return fail(at, 'expected a nonempty union')
				value.forEach((child, index) => visit(child, [...at, index]))
			} else if (key === 'type') {
				if (typeof value !== 'string' || !wireTypes.has(value))
					return fail(at, 'unsupported wire type')
			} else if (key === 'required') {
				if (
					!Array.isArray(value) ||
					!value.every((name) => typeof name === 'string') ||
					new Set(value).size !== value.length
				)
					return fail(at, 'expected unique property names')
				for (const name of value)
					if (!record(node.properties) || !Object.hasOwn(node.properties, name))
						return fail(at, `required property "${name}" has no declared schema`)
			} else if (key === 'enum') {
				if (!Array.isArray(value) || value.length === 0 || !value.every(scalar))
					return fail(at, 'expected scalar choices')
				if (new Set(value).size !== value.length || !value.every((v) => literalFits(v, node.type)))
					return fail(at, 'expected unique choices consistent with the declared type')
			} else if (key === 'const') {
				if (!scalar(value) || !literalFits(value, node.type))
					return fail(at, 'expected a scalar literal consistent with the declared type')
			} else if (numberKeywords.has(key) || key === 'multipleOf') {
				if (typeof value !== 'number' || (key === 'multipleOf' && value <= 0))
					return fail(at, 'invalid numeric constraint')
			} else if (countKeywords.has(key)) {
				if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
					return fail(at, 'expected a nonnegative count')
			} else if (key === 'examples') {
				if (!Array.isArray(value)) return fail(at, 'expected an array of examples')
			} else if (['readOnly', 'writeOnly', 'deprecated', 'uniqueItems'].includes(key)) {
				if (typeof value !== 'boolean') return fail(at, 'expected a boolean')
			} else if (key !== 'default') return fail(at, 'unsupported wire schema keyword')
		}
	}
}
