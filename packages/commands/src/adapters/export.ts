import { RpcPromise, RpcStub, RpcTarget } from 'capnweb'
import { compileLayout } from '../argv/compile'
import type { CommandExports, ExportedCommand } from '../types'
import { cloneJsonValue } from '../internal/json'
import { deepFreeze } from '../internal/freeze'
import { assertCommandWireSchema } from '../wire-schema'
import { schemaReferences } from '../schema-references'
import { commandAnnotations } from '../internal/annotations'
import { normalizeRequiredContexts } from '../internal/required-contexts'

const descriptorFields = new Set([
	'node',
	'name',
	'description',
	'inputSchema',
	'outputSchema',
	'cli',
	'annotations',
	'requiredContexts',
])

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

function checkFields(schema: Record<string, unknown>, path: string, output: boolean): void {
	for (const [key, child] of Object.entries(schema.properties ?? {})) {
		assertDataField(key, path, output)
		checkFields(child, `${path}.${key}`, output)
	}
	for (const [key, child] of Object.entries(schema.$defs ?? {}))
		checkFields(child, `${path}.$defs.${key}`, output)
	for (const key of ['items', 'additionalProperties'] as const) {
		const child = schema[key]
		if (child && typeof child === 'object')
			checkFields(child as Record<string, unknown>, path, output)
	}
	if (Array.isArray(schema.anyOf))
		for (const child of schema.anyOf) checkFields(child, path, output)
}

export function checkedExports<Node>(
	members: CommandExports<Node>,
	options?: { validateCli?: boolean },
): CommandExports<Node> {
	const snapshot = cloneJsonValue(members) as Record<string, Record<string, ExportedCommand<Node>>>
	const record = (value: unknown): boolean =>
		!!value && typeof value === 'object' && !Array.isArray(value)
	if (!record(snapshot)) throw new TypeError('Expected exported command groups')
	for (const [group, methods] of Object.entries(snapshot)) {
		assertRpcMethodName(group, group)
		if (!record(methods)) throw new TypeError(`Expected methods for ${group}`)
		for (const [name, command] of Object.entries(methods)) {
			const path = `${group}.${name}`
			assertRpcMethodName(name, path)
			if (
				!record(command) ||
				!record(command.node) ||
				typeof command.name !== 'string' ||
				!command.name.trim() ||
				typeof command.description !== 'string' ||
				!command.description.trim() ||
				command.description.length > 4000
			)
				throw new TypeError(`Invalid command descriptor at ${path}`)
			try {
				for (const field of Object.keys(command))
					if (!descriptorFields.has(field))
						throw new TypeError(`Unknown command descriptor field "${field}"`)
				for (const field of ['input', 'output'] as const) {
					const schema = command[`${field}Schema`]
					assertCommandWireSchema(schema, path, field)
					checkFields(schema, `${path}.${field}`, field === 'output')
				}
				if (command.annotations !== undefined) commandAnnotations(command.annotations)
				if (command.requiredContexts !== undefined) {
					const { requiredContexts, ...descriptor } = command
					const names = normalizeRequiredContexts(requiredContexts, path)
					methods[name] = names ? { ...descriptor, requiredContexts: names } : descriptor
				}
				if (
					schemaReferences(command.inputSchema).chain(command.inputSchema).at(-1)?.type !== 'object'
				)
					throw new TypeError(`Expected object input for ${path}`)
				if (options?.validateCli && command.cli !== undefined) compileLayout(command, command.cli)
			} catch (cause) {
				const source = JSON.stringify(command.node) + ' / ' + command.name
				throw new TypeError(
					`Cannot export ${source} at ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
					{ cause },
				)
			}
		}
	}
	return deepFreeze(snapshot)
}
