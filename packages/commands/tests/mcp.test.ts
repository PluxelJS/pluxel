import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { Result, TaggedError } from '@pluxel/core/better-result'
import { createCoreContextHost } from '@pluxel/core/host'
import { createCoreInternalTestHost } from '@pluxel/core/internal/test'
import { describe, expect, it } from 'vitest'
import { DependencyError } from '../src/index'
import { createMcpCommandHandler, projectCommandTools } from '../src/mcp'
import {
	Commands,
	commands,
	createCommandGateway,
	defineCallContext,
	defineCommandApi,
	defineCommandSpec,
	definePluginCommands,
} from '../src/pluxel'
import { Type } from '../src/typebox'

const callerKey = defineCallContext<string>('mcp.caller')

class DocumentMissing extends TaggedError('document_missing')<{
	readonly message: string
	readonly docId: string
	readonly cause?: unknown
}> {
	override readonly name = 'DocumentMissing'
	readonly code = 'document_missing'
}

@Plugin()
class McpDemoPlugin extends BasePlugin {
	override init() {
		this.ctx.service(Commands).register(mcpCommands, {
			docs: {
				read: ({ docId }, { caller }) => {
					if (docId === 'missing') {
						return Result.err(
							new DocumentMissing({
								message: 'Document not found',
								docId,
								cause: new Error('private stack detail'),
							}),
						)
					}
					if (docId === 'dep') {
						return Result.err(
							new DependencyError({
								message: 'internal postgres credentials leaked',
								retryable: true,
							}),
						)
					}
					if (docId === 'crash') {
						throw new Error('sensitive unhandled crash')
					}
					return Result.ok({ docId, text: `${caller}:${docId}` })
				},
				count: ({ text }) => Result.ok(text.length),
			},
		})
	}
}

const mcpRef = definePluginRef<McpDemoPlugin>()

const mcpCommands = definePluginCommands(mcpRef, {
	docs: {
		read: defineCommandSpec({
			title: 'Read Doc',
			description: 'Read a document by id.',
			input: Type.Object({ docId: Type.String({ minLength: 1 }) }),
			output: Type.Object({ docId: Type.String(), text: Type.String() }),
			context: { caller: callerKey },
			annotations: { effect: 'read' },
			errors: [DocumentMissing],
		}),
		count: defineCommandSpec({
			description: 'Return character count of text.',
			input: Type.Object({ text: Type.String() }),
			output: Type.Integer(),
			annotations: { effect: 'read' },
		}),
	},
})

const mcpApi = defineCommandApi({
	docs: mcpCommands.docs,
})

function createCommandsHost() {
	const commandService = commands()
	return createCoreInternalTestHost(
		{},
		{
			createRootContext: (config) =>
				createCoreContextHost({
					...config,
					services: commandService.provides,
					createLifecycleHooks: commandService.lifecycle,
				}).createRoot(),
		},
	)
}

describe('createMcpCommandHandler', () => {
	it('projects tools and executes object outputs, wrapped primitive outputs, unknown tools, and sanitized failures', async () => {
		const gateway = await createCommandGateway(mcpApi)
		await using host = createCommandsHost()
		await host.start(McpDemoPlugin)
		const directory = host.ctx.service(Commands)

		const handler = createMcpCommandHandler(gateway, directory)
		expect(handler.tools).toEqual(projectCommandTools(gateway.manifest))

		const readTool = handler.tools.find((entry) => entry.tool.name === 'docs_read')!
		const countTool = handler.tools.find((entry) => entry.tool.name === 'docs_count')!
		expect(readTool).toMatchObject({
			path: 'docs.read',
			wrapOutput: false,
			requiredContexts: ['mcp.caller'],
			errorReasons: ['document_missing'],
			tool: {
				name: 'docs_read',
				title: 'Read Doc',
				annotations: { readOnlyHint: true },
			},
		})
		expect(readTool.tool.annotations).toEqual({ readOnlyHint: true })
		expect(countTool.tool.title).toBeUndefined()
		expect(countTool.tool.annotations).toEqual({ readOnlyHint: true })
		expect(countTool).toMatchObject({
			path: 'docs.count',
			wrapOutput: true,
			tool: {
				name: 'docs_count',
				outputSchema: {
					type: 'object',
					properties: { value: { $ref: '#/$defs/contract' } },
					required: ['value'],
				},
			},
		})

		// Object output (wrapOutput: false)
		const readOk = await handler.callTool(
			'docs_read',
			{ docId: 'guide' },
			{ context: [callerKey.of('alice')] },
		)
		expect(readOk).toEqual({
			isError: false,
			structuredContent: { docId: 'guide', text: 'alice:guide' },
		})

		// Primitive output (wrapOutput: true -> { value })
		const countOk = await handler.callTool('docs_count', { text: 'hello' })
		expect(countOk).toEqual({
			isError: false,
			structuredContent: { value: 5 },
		})

		// Explicit null args must fail validation rather than being coerced to {}
		const nullArgs = await handler.callTool('docs_count', null)
		expect(nullArgs).toMatchObject({
			isError: true,
			failure: { path: 'docs.count', _tag: 'InputValidationError' },
		})

		// Unknown tool
		const unknown = await handler.callTool('docs_unknown', {})
		expect(unknown).toEqual({
			isError: true,
			failure: {
				_tag: 'CommandNotFoundError',
				message: 'Unknown MCP tool "docs_unknown"',
			},
		})

		// Missing required context
		const missingCtx = await handler.callTool('docs_read', { docId: 'guide' })
		expect(missingCtx).toEqual({
			isError: true,
			failure: {
				path: 'docs.read',
				_tag: 'ContextRequiredError',
				message: 'Command requires trusted context',
				missing: ['mcp.caller'],
			},
		})

		// Declared TaggedError -> sanitized CommandRejectedError (cause stripped)
		const missingDoc = await handler.callTool(
			'docs_read',
			{ docId: 'missing' },
			{ context: [callerKey.of('alice')] },
		)
		expect(missingDoc).toEqual({
			isError: true,
			failure: {
				path: 'docs.read',
				_tag: 'CommandRejectedError',
				reason: 'document_missing',
				message: 'Document not found',
				details: { docId: 'missing' },
			},
		})

		// DependencyError -> redacted public message
		const depErr = await handler.callTool(
			'docs_read',
			{ docId: 'dep' },
			{ context: [callerKey.of('alice')] },
		)
		expect(depErr).toEqual({
			isError: true,
			failure: {
				path: 'docs.read',
				_tag: 'DependencyError',
				message: 'Command dependency unavailable',
				retryable: true,
			},
		})

		// Unhandled throw -> sanitized InternalCommandError
		const internalErr = await handler.callTool(
			'docs_read',
			{ docId: 'crash' },
			{ context: [callerKey.of('alice')] },
		)
		expect(internalErr).toEqual({
			isError: true,
			failure: {
				path: 'docs.read',
				_tag: 'InternalCommandError',
				message: 'Command failed',
			},
		})

		// Invalid input -> InputValidationError
		const invalidInput = await handler.callTool(
			'docs_read',
			{ docId: '' },
			{ context: [callerKey.of('alice')] },
		)
		expect(invalidInput).toMatchObject({
			isError: true,
			failure: {
				path: 'docs.read',
				_tag: 'InputValidationError',
				issues: [{ path: ['docId'] }],
			},
		})

		// Digest mismatch forwarded cleanly
		const staleDigest = await handler.callTool(
			'docs_count',
			{ text: 'hi' },
			{
				expectedDigest: '0'.repeat(64),
			},
		)
		expect(staleDigest).toEqual({
			isError: true,
			failure: {
				_tag: 'PublicationGoneError',
				message: 'Command contract digest does not match this deployment',
				expectedDigest: gateway.manifest.digest,
			},
		})
	})
})
