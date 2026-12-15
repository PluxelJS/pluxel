import { RpcPromise, RpcStub, RpcTarget } from 'capnweb'
import { assertCommandWireSchema } from '../wire-schema'
import { schemaReferences, visitSchema } from '../schema-references'

export function assertRpcMethodName(name: string, path: string): void {
	if (
		typeof name !== 'string' ||
		!name.trim() ||
		name === 'toJSON' ||
		name in RpcStub.prototype ||
		name in RpcPromise.prototype ||
		name in RpcTarget.prototype
	)
		throw new TypeError(`Unusable Cap’n Web method at ${path}`)
}

export function assertDataField(key: string, path: string, output: boolean): void {
	if (
		key in Object.prototype ||
		key === 'toJSON' ||
		(output && (key in RpcPromise.prototype || key in RpcStub.prototype))
	)
		throw new TypeError(`Cap’n Web cannot project ${path}.${key}`)
}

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
