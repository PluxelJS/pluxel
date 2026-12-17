import { assertCommandWireSchema } from '../wire-schema'
import { schemaReferences, visitSchema } from '../schema-references'

/** Matches Cap’n Web's DEFAULT_MAX_DEPTH (256) without importing the optional capnweb peer at runtime. */
export const maxWireDepth = 256

/** Prototype keys on Cap’n Web RpcPromise/RpcStub that cannot appear on projected output objects. */
export const reservedOutputFields: ReadonlySet<string> = new Set([
	'then',
	'catch',
	'finally',
	'map',
	'dup',
	'onRpcBroken',
])

export function assertDataField(key: string, path: string, output: boolean): void {
	if (key in Object.prototype || key === 'toJSON' || (output && reservedOutputFields.has(key)))
		throw new TypeError(`Command wire data cannot project ${path}.${key}`)
}

export const wireJsonChecks: Readonly<{
	readonly maxDepth: number
	readonly onKey: (key: string) => void
}> = Object.freeze({
	maxDepth: maxWireDepth,
	onKey: (key: string): void => assertDataField(key, 'output', true),
})

function checkSchemaFields(
	schema: Readonly<Record<string, unknown>>,
	base: string,
	output: boolean,
) {
	visitSchema(schema, (node, path) => {
		for (const key of Object.keys(node.properties ?? {}))
			assertDataField(key, [base, ...path].join('.'), output)
	})
}

export function assertCommandRpcSchemas(
	input: Readonly<Record<string, unknown>>,
	output: Readonly<Record<string, unknown>>,
	path: string,
): void {
	assertCommandWireSchema(input, path, 'input')
	assertCommandWireSchema(output, path, 'output')
	if (schemaReferences(input).chain(input).at(-1)?.type !== 'object')
		throw new TypeError(`Expected object input for ${path}`)
	checkSchemaFields(input, `${path}.input`, false)
	checkSchemaFields(output, `${path}.output`, true)
}
