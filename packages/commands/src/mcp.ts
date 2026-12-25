import type { CommandManifest } from './adapters/manifest'
import type { CommandGateway, CommandGatewayCallOptions } from './internal/gateway'
import type { CommandPublicFailure } from './internal/result'
import type { PublishedCommandAnnotations } from './types'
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
	readonly path: string
	readonly wrapOutput: boolean
	readonly requiredContexts?: readonly string[]
	readonly errorReasons?: readonly string[]
	readonly tool: {
		readonly name: string
		readonly title?: string
		readonly description: string
		readonly inputSchema: ObjectToolSchema
		readonly outputSchema: ObjectToolSchema
		readonly annotations: {
			readonly readOnlyHint: boolean
			readonly destructiveHint?: boolean
			readonly idempotentHint?: boolean
		}
	}
}

export type McpCommandCallResult =
	| {
			readonly isError: false
			readonly structuredContent: Readonly<Record<string, unknown>>
	  }
	| {
			readonly isError: true
			readonly failure: CommandPublicFailure
	  }

export interface McpCommandHandler<ContextEntry = unknown> {
	readonly tools: readonly McpCommandTool[]
	callTool(
		name: string,
		args: unknown,
		options?: CommandGatewayCallOptions<ContextEntry>,
	): Promise<McpCommandCallResult>
}

function projectMcpAnnotations(
	annotations: PublishedCommandAnnotations,
): McpCommandTool['tool']['annotations'] {
	if (annotations.effect === 'read') {
		return { readOnlyHint: true }
	}
	return {
		readOnlyHint: false,
		destructiveHint: annotations.effect === 'destructive',
		...(annotations.idempotent === undefined ? {} : { idempotentHint: annotations.idempotent }),
	}
}

/** Project a compiled command manifest to MCP tool definitions. */
export function projectCommandTools(manifest: CommandManifest): readonly McpCommandTool[] {
	const names = new Set<string>()
	return deepFreeze(
		manifest.commands.map((member) => {
			const { path, title, description, annotations, requiredContexts, errorReasons } = member
			const name = path
				.replaceAll('.', '_')
				.replaceAll(/[^a-zA-Z0-9_-]/g, '_')
				.slice(0, 64)
			if (names.has(name))
				throw new TypeError(`MCP tool name "${name}" conflicts with another command`)
			names.add(name)
			const output = schemaReferences(member.outputSchema).chain(member.outputSchema).at(-1)!
			return {
				path,
				wrapOutput: output.type !== 'object',
				...(requiredContexts ? { requiredContexts: [...requiredContexts] } : {}),
				...(errorReasons ? { errorReasons: [...errorReasons] } : {}),
				tool: {
					name,
					...(title === undefined ? {} : { title }),
					description,
					inputSchema: objectToolSchema(member.inputSchema),
					outputSchema: objectToolSchema(member.outputSchema),
					annotations: projectMcpAnnotations(annotations),
				},
			}
		}),
	)
}

/**
 * Bind an MCP tool catalog and dispatcher directly to a transport-agnostic `CommandGateway`.
 * Handles non-object `wrapOutput` projection and sanitized public failures at the MCP boundary.
 */
export function createMcpCommandHandler<Directory, ContextEntry>(
	gateway: CommandGateway<any, boolean, Directory, ContextEntry>,
	directory: Directory,
): McpCommandHandler<ContextEntry> {
	const tools = projectCommandTools(gateway.manifest)
	const byToolName = new Map(tools.map((entry) => [entry.tool.name, entry]))

	return Object.freeze({
		tools,
		async callTool(
			name: string,
			args: unknown,
			options?: CommandGatewayCallOptions<ContextEntry>,
		): Promise<McpCommandCallResult> {
			const entry = byToolName.get(name)
			if (!entry) {
				return {
					isError: true,
					failure: { _tag: 'CommandNotFoundError', message: `Unknown MCP tool "${name}"` },
				}
			}
			const result = await gateway.invoke(
				directory,
				entry.path,
				args === undefined ? {} : args,
				options,
			)
			if (result.isErr()) {
				return { isError: true, failure: result.error }
			}
			const structuredContent = entry.wrapOutput
				? { value: result.value }
				: (result.value as Readonly<Record<string, unknown>>)
			return { isError: false, structuredContent }
		},
	})
}
