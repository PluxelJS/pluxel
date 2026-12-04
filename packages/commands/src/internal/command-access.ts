import { isSchemaRecord, schemaReferences, type JsonSchema } from '../schema-references'
import { CommandError, type PublishedCommandDescriptor } from '../types'

function invalid(path: string, message: string): CommandError<'COMMAND_CONFIG'> {
	return new CommandError('COMMAND_CONFIG', 'Invalid command access requirement', {
		message: `${message} at ${path}`,
		details: { command: path, field: 'access' },
	})
}

function checkFields(path: string, value: unknown, allowed: readonly string[]): void {
	if (!isSchemaRecord(value) || Object.keys(value).some((key) => !allowed.includes(key)))
		throw invalid(path, 'Invalid command access fields')
}

/** Check the public statement used by the manifest, generator and RPC admission. */
export function assertCommandAccess(
	path: string,
	access: PublishedCommandDescriptor['access'],
	input: JsonSchema,
): void {
	if (access === undefined) return
	if (!isSchemaRecord(access)) throw invalid(path, 'Invalid command access')
	if (access.kind === 'plain' || access.kind === 'caller') {
		checkFields(path, access, ['kind'])
		return
	}
	checkFields(path, access, ['kind', 'definition', 'action', 'scope'])
	if (
		access.kind !== 'permission' ||
		typeof access.definition !== 'string' ||
		!access.definition.trim() ||
		typeof access.action !== 'string' ||
		!access.action.trim()
	)
		throw invalid(path, 'Expected a permission action and its definition')
	if (access.scope === undefined) return
	checkFields(path, access.scope, ['key', 'fromInput'])
	const { key, fromInput } = access.scope
	const object = schemaReferences(input).chain(input).at(-1)
	if (
		typeof key !== 'string' ||
		!key.trim() ||
		typeof fromInput !== 'string' ||
		!isSchemaRecord(object?.properties) ||
		!Object.hasOwn(object.properties, fromInput) ||
		!Array.isArray(object.required) ||
		!object.required.includes(fromInput)
	)
		throw invalid(path, 'Expected a scope key and a required input field')
}
