import { isStrictJsonSnapshot, sameJsonFact } from './internal/json'

export type JsonSchema = Record<string, unknown>

export function isSchemaRecord(value: unknown): value is JsonSchema {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function schemaPointer(path: readonly (string | number)[]): string {
	return (
		'#' + path.map((key) => '/' + String(key).replaceAll('~', '~0').replaceAll('/', '~1')).join('')
	)
}

/** Traverse only schema positions. Default values and examples are opaque JSON. */
export function visitSchema(
	root: JsonSchema,
	visit: (node: JsonSchema, path: (string | number)[]) => void,
): void {
	const ancestors = new WeakSet<object>()
	walk(root, [])
	function walk(node: JsonSchema, path: (string | number)[]): void {
		if (ancestors.has(node)) throw new TypeError('Cyclic schema object; use a recursive $ref')
		ancestors.add(node)
		visit(node, path)
		for (const key of ['$defs', 'properties', 'patternProperties']) {
			const children = node[key]
			if (isSchemaRecord(children)) {
				for (const [name, child] of Object.entries(children)) {
					if (isSchemaRecord(child)) walk(child, [...path, key, name])
				}
			}
		}
		for (const key of ['items', 'additionalProperties', 'not', 'anyOf', 'allOf']) {
			const child = node[key]
			if (isSchemaRecord(child)) walk(child, [...path, key])
			else if (Array.isArray(child)) {
				for (const [index, entry] of child.entries()) {
					if (isSchemaRecord(entry)) walk(entry, [...path, key, index])
				}
			}
		}
		ancestors.delete(node)
	}
}

/** In a detached tree, leave the first definition's ID and retain every JSON Pointer location. */
export function normalizeRepeatedSchemaIds(root: JsonSchema): void {
	const definitions = new Map<string, JsonSchema>()
	const repeated: JsonSchema[] = []
	visitSchema(root, (node) => {
		if (typeof node.$id !== 'string') return
		const prior = definitions.get(node.$id)
		if (!prior) definitions.set(node.$id, node)
		else if (sameJsonFact(node, prior)) repeated.push(node)
		else throw new TypeError(`Conflicting embedded schema ID ${JSON.stringify(node.$id)}`)
	})
	for (const node of repeated) delete node.$id
}

const referenceIndexes = new WeakMap<JsonSchema, ReadonlyMap<string, JsonSchema>>()

function indexSchema(root: JsonSchema) {
	const cached = referenceIndexes.get(root)
	if (cached) return cached
	const targets = new Map<string, JsonSchema>()
	visitSchema(root, (node, path) => {
		targets.set(schemaPointer(path), node)
		if (typeof node.$id === 'string' && !targets.has(node.$id)) targets.set(node.$id, node)
	})
	if (isStrictJsonSnapshot(root)) referenceIndexes.set(root, targets)
	return targets
}

export function schemaReferences(root: JsonSchema): {
	resolve: (reference: string) => JsonSchema
	chain: (node: JsonSchema) => readonly JsonSchema[]
} {
	// The MCP projection rewrites mutable IDs in place after capturing its resolver.
	let targets = isStrictJsonSnapshot(root) ? undefined : indexSchema(root)
	function resolve(reference: string): JsonSchema {
		targets ??= indexSchema(root)
		const target = targets.get(reference)
		if (!target) throw new TypeError(`Unresolved schema reference ${JSON.stringify(reference)}`)
		return target
	}
	function chain(node: JsonSchema): readonly JsonSchema[] {
		if (typeof node.$ref !== 'string') return [node]
		const seen = new Set<JsonSchema>()
		while (true) {
			if (seen.has(node))
				throw new TypeError('Recursive reference must descend into an object or array')
			seen.add(node)
			if (typeof node.$ref !== 'string') return [...seen]
			node = resolve(node.$ref)
		}
	}
	return { resolve, chain }
}
