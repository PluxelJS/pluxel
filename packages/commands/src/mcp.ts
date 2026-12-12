import type { CommandManifest } from './adapters/manifest'
import { cloneJsonValue } from './internal/json'
import { deepFreeze } from './internal/freeze'
import { schemaPointer, schemaReferences, visitSchema, type JsonSchema } from './schema-references'

type ObjectToolSchema = Readonly<JsonSchema> & { readonly type: 'object' }

function objectToolSchema(schema: Readonly<JsonSchema>): ObjectToolSchema {
	const document = cloneJsonValue(schema) as JsonSchema
	const refs = schemaReferences(document)
	const target = refs.chain(document).at(-1)!
	const prefix = '#/$defs/contract'
	const pointers = new Map<JsonSchema, string>()
	let hasRef = false
	visitSchema(document, (node, path) => pointers.set(node, prefix + schemaPointer(path).slice(1)))
	visitSchema(document, (node) => {
		if (typeof node.$ref === 'string') {
			hasRef = true
			node.$ref = pointers.get(refs.resolve(node.$ref))!
		}
		delete node.$id
		delete node.$schema
	})
	if (target.type !== 'object') {
		return {
			type: 'object',
			properties: { value: { $ref: prefix } },
			required: ['value'],
			additionalProperties: false,
			$defs: { contract: document },
		}
	}
	return hasRef
		? { ...target, type: 'object', $defs: { contract: document } }
		: { ...target, type: 'object' }
}

export interface McpCommandTool {
	readonly path: readonly string[]
	readonly wrapOutput: boolean
	readonly requiredContexts?: readonly string[]
	readonly tool: {
		readonly name: string
		readonly description: string
		readonly inputSchema: ObjectToolSchema
		readonly outputSchema: ObjectToolSchema
		readonly annotations?: {
			readonly title?: string
			readonly readOnlyHint?: boolean
			readonly destructiveHint?: boolean
			readonly idempotentHint?: boolean
		}
	}
}

/** Project an authorized publication manifest to MCP tools. The application owns transport and dispatch. */
export function projectCommandTools(manifest: CommandManifest): readonly McpCommandTool[] {
	const names = new Set<string>()
	return deepFreeze(
		manifest.commands.map((member) => {
			const { path, description, annotations, requiredContexts } = member
			const name = path
				.join('_')
				.replaceAll(/[^a-zA-Z0-9_-]/g, '_')
				.slice(0, 64)
			if (names.has(name))
				throw new TypeError(`MCP tool name "${name}" conflicts with another command`)
			names.add(name)
			const output = schemaReferences(member.outputSchema).chain(member.outputSchema).at(-1)!
			return {
				path: [...path],
				wrapOutput: output.type !== 'object',
				...(requiredContexts ? { requiredContexts: [...requiredContexts] } : {}),
				tool: {
					name,
					description,
					inputSchema: objectToolSchema(member.inputSchema),
					outputSchema: objectToolSchema(member.outputSchema),
					...(annotations
						? {
								annotations: {
									...(annotations.title === undefined ? {} : { title: annotations.title }),
									...(annotations.readOnly === undefined
										? {}
										: { readOnlyHint: annotations.readOnly }),
									...(annotations.destructive === undefined
										? {}
										: { destructiveHint: annotations.destructive }),
									...(annotations.idempotent === undefined
										? {}
										: { idempotentHint: annotations.idempotent }),
								},
							}
						: {}),
				},
			}
		}),
	)
}
