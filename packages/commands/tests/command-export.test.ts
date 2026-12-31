import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { newHttpBatchRpcSession, nodeHttpBatchRpcResponse, RpcStub } from 'capnweb'
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { Result, TaggedError } from '@pluxel/core/better-result'
import { createCoreContextHost } from '@pluxel/core/host'
import { createCoreInternalTestHost } from '@pluxel/core/internal/test'
import { expect, it } from 'vitest'
import {
	createCommandClient,
	discoverCommandManifest,
	openCapnwebSession,
	readCommandFailure,
	sanitizeCommandRpcError,
	type CommandApiErrors,
	type CommandGatewayRpc,
} from '../src/capnweb'
import { createCommandManifest } from '../src/manifest'
import { projectCommandTools } from '../src/mcp'
import {
	Commands,
	commands,
	createCommandGateway,
	defineCallContext,
	defineCommandApi,
	defineCommandSpec,
	definePluginCommands,
	describeCommand,
} from '../src/pluxel'
import { Type } from '../src/typebox'

const reportReader = defineCallContext<string>('reports.reader', {
	validate(value) {
		if (typeof value !== 'string') throw new TypeError('Expected a reader identifier')
	},
})

class ProjectNotFound extends TaggedError('project_not_found')<{
	readonly message: string
	readonly project: string
	readonly cause?: unknown
}> {
	override readonly name = 'ProjectNotFound'
	readonly code = 'project_not_found'
}

@Plugin()
class Reports extends BasePlugin {
	init() {
		this.ctx.service(Commands).register(reportCommands, {
			read: ({ project, label }, { reader }) =>
				project === 'missing'
					? Result.err(new ProjectNotFound({ message: 'Project not found', project }))
					: Result.ok({ text: [reader, project, label].filter(Boolean).join('/') }),
			size: ({ text }) => Result.ok(text.length),
			erase: () => Result.ok(null),
			ping: ({ text }) => Result.ok(text.length),
		})
	}
}

const reportsRef = definePluginRef<Reports>()

const reportCommands = definePluginCommands(reportsRef, {
	read: defineCommandSpec({
		description: 'Read a project report',
		input: Type.Object({
			project: Type.String(),
			/** A label included in the returned report text. */
			label: Type.Optional(Type.String()),
		}),
		output: Type.Object({ text: Type.String() }),
		annotations: { effect: 'read' },
		context: { reader: reportReader },
		errors: [ProjectNotFound],
	}),
	size: defineCommandSpec({
		description: 'Measure report text',
		input: Type.Object({ text: Type.String() }),
		output: Type.Integer(),
		annotations: { effect: 'read' },
	}),
	erase: defineCommandSpec({
		description: 'Delete a report',
		input: Type.Object({}),
		output: Type.Null(),
		annotations: { effect: 'destructive' },
	}),
	ping: defineCommandSpec({
		description: 'Measure report text at root',
		input: Type.Object({ text: Type.String() }),
		output: Type.Integer(),
		annotations: { effect: 'read' },
	}),
})

const appApi = defineCommandApi({
	admin: {
		reports: {
			read: reportCommands.read,
			size: reportCommands.size,
			erase: reportCommands.erase,
		},
	},
	ping: reportCommands.ping,
})
type AppCommandErrors = CommandApiErrors<typeof appApi>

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

it('compiles before starting the Host and pipelines contextual calls through single-invoke gateway sessions', async () => {
	const gateway = await createCommandGateway(appApi, { catalog: true })
	expect(gateway.manifest).toEqual(await createCommandManifest(appApi))
	expect(gateway.manifest.schemaVersion).toBe(6)
	expect(gateway.manifest.commands.find(({ path }) => path === 'admin.reports.read')).toMatchObject(
		{
			path: 'admin.reports.read',
			requiredContexts: ['reports.reader'],
			errorReasons: ['project_not_found'],
		},
	)

	await using host = createCommandsHost()
	const directory = host.ctx.service(Commands)
	const context = [reportReader.of('job:reader')]

	using local = createCommandClient<typeof appApi>(
		new RpcStub(openCapnwebSession(gateway, directory, { context })),
	)
	await expect(local.invoke('admin.reports.read', { project: 'weekly' })).rejects.toMatchObject({
		commandFailure: { _tag: 'CommandNotFoundError', path: 'admin.reports.read' },
	})
	await host.start(Reports)
	using sessionTarget = openCapnwebSession(gateway, directory, { context })
	await expect(sessionTarget.invoke('admin.reports.read', { project: 'weekly' })).resolves.toEqual({
		text: 'job:reader/weekly',
	})

	const credential = 'Bearer test-reader'
	let posts = 0
	const server = createServer((req, res) => {
		if (req.headers.authorization !== credential) {
			res.writeHead(401).end()
			return
		}
		posts++
		const target = openCapnwebSession(gateway, directory, { context })
		void nodeHttpBatchRpcResponse(req, res, target, { onSendError: sanitizeCommandRpcError })
	})
	try {
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
		const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
		const request = () => new Request(url, { headers: { Authorization: credential } })
		const anonymous = await fetch(url)
		expect(anonymous.status).toBe(401)
		const manifest = await discoverCommandManifest(request())
		expect(manifest.commands.map(({ path }) => path)).toEqual([
			'admin.reports.erase',
			'admin.reports.read',
			'admin.reports.size',
			'ping',
		])
		expect(
			projectCommandTools(manifest).find(({ tool }) => tool.name === 'admin_reports_read'),
		).toMatchObject({
			path: 'admin.reports.read',
			errorReasons: ['project_not_found'],
			tool: { inputSchema: { required: ['project'] } },
		})

		async function measure(project: string) {
			using stub = newHttpBatchRpcSession<CommandGatewayRpc>(request())
			const api = createCommandClient<typeof appApi>(stub)
			using first = api.invoke('admin.reports.read', { project })
			return await api.invoke('ping', { text: first.text })
		}
		await expect(measure('weekly')).resolves.toBe('job:reader/weekly'.length)
		expect(posts).toBe(2)

		const failure = readCommandFailure(await measure('missing').catch((error: unknown) => error))
		expect(failure).toEqual({
			path: 'admin.reports.read',
			_tag: 'CommandRejectedError',
			reason: 'project_not_found',
			message: 'Project not found',
			details: { project: 'missing' },
		} satisfies AppCommandErrors['admin.reports.read'])
		expect(posts).toBe(3)

		await expect(local.invoke('admin.reports.read', { project: 'weekly' })).resolves.toMatchObject({
			text: 'job:reader/weekly',
		})
		await host.remove(Reports).commit()
		await expect(local.invoke('admin.reports.read', { project: 'weekly' })).rejects.toMatchObject({
			commandFailure: { _tag: 'CommandNotFoundError', path: 'admin.reports.read' },
		})
		expect(await local.catalog.manifest()).toEqual(manifest)
		await host.start(Reports)
		await expect(local.invoke('admin.reports.read', { project: 'weekly' })).resolves.toMatchObject({
			text: 'job:reader/weekly',
		})
	} finally {
		server.closeAllConnections()
		await server[Symbol.asyncDispose]()
	}
})

it('validates the static publication without a running Host, rejecting invalid segments and duplicate mounts', () => {
	expect(() =>
		defineCommandApi({
			get reports(): typeof reportCommands {
				throw new Error('Command API getters must not run')
			},
		}),
	).toThrow('enumerable data property')
	expect(() => defineCommandApi({ reports: {} })).toThrow('at least one command')

	for (const segment of ['', 'a.b', 'a b', 'a\nb', 'a/b', 'note:read']) {
		expect(() => defineCommandApi({ [segment]: reportCommands.read })).toThrow(
			expect.objectContaining({
				_tag: 'CommandConfigError',
				message: expect.stringContaining('Invalid command tree key'),
			}),
		)
		expect(() => defineCommandApi({ reports: { [segment]: reportCommands.read } })).toThrow(
			expect.objectContaining({
				_tag: 'CommandConfigError',
				message: expect.stringContaining('Invalid command tree key'),
			}),
		)
	}

	expect(() =>
		defineCommandApi({
			admin: { reports: { size: reportCommands.size } },
			ping: reportCommands.size,
		}),
	).toThrow(
		expect.objectContaining({
			_tag: 'CommandConfigError',
			details: expect.objectContaining({
				command: 'size',
				reason: 'duplicate',
			}),
		}),
	)
})

it('validates a pure spec before binding a Plugin and derives sorted unique errorReasons', () => {
	const input = Type.Object({})
	const output = Type.Null()
	const options = {
		description: 'Valid command',
		input,
		output,
		annotations: { effect: 'read' as const },
	}
	class ReservedInput extends TaggedError('InputValidationError')<{ message: string }> {}
	class ReservedRejected extends TaggedError('CommandRejectedError')<{ message: string }> {}
	for (const error of [ReservedInput, ReservedRejected]) {
		expect(() => defineCommandSpec({ ...options, errors: [error] })).toThrow(
			'Reserved command error tag',
		)
	}
	class NotSnakeCase extends TaggedError('CommandDomainError')<{ message: string }> {}
	expect(() => defineCommandSpec({ ...options, errors: [NotSnakeCase] })).toThrow(
		'Expected a snake_case domain error tag',
	)
	expect(() => defineCommandSpec({ ...options, errors: [Error] } as never)).toThrow(
		'derived from TaggedError',
	)
	expect(() => defineCommandSpec({ ...options, description: '  ' })).toThrow('Command description')
	expect(() =>
		defineCommandSpec({
			description: 'Missing input',
			output,
			annotations: { effect: 'read' },
		} as never),
	).toThrow('explicit input schema')
	expect(() =>
		defineCommandSpec({
			description: 'Missing output',
			input,
			annotations: { effect: 'read' },
		} as never),
	).toThrow('explicit output schema')
	expect(() =>
		defineCommandSpec({ description: 'Missing effect', input, output } as never),
	).toThrow('annotations')
	expect(() =>
		defineCommandSpec({ ...options, context: { signal: reportReader } } as never),
	).toThrow('Invalid command context property signal')
	expect(() => defineCommandSpec({ ...options, context: { reader: {} } } as never)).toThrow(
		'Invalid command context property reader',
	)
	class ZetaError extends TaggedError('zeta_error')<{ message: string }> {
		override readonly name = 'ZetaError'
		readonly code = 'zeta_error'
		constructor(value: string) {
			super({ message: value.trim() })
		}
	}
	class AlphaError extends TaggedError('alpha_error')<{ message: string }> {
		override readonly name = 'AlphaError'
		readonly code = 'alpha_error'
	}
	const errors = [ZetaError, AlphaError, ZetaError]
	const spec = defineCommandSpec({ ...options, errors })
	errors.length = 0
	expect(Object.isFrozen(spec.errors)).toBe(true)
	expect(spec.errors?.[0]).toBe(ZetaError)
	expect(Object.isFrozen(ZetaError)).toBe(false)
	const plainSpec = defineCommandSpec(options)
	const defs = definePluginCommands(reportsRef, {
		withErrors: spec,
		plain: plainSpec,
	})
	expect(describeCommand(defs.withErrors).errorReasons).toEqual(['alpha_error', 'zeta_error'])
	expect(describeCommand(defs.plain).errorReasons).toBeUndefined()

	for (const key of ['', 'a.b', 'a b', 'a\nb']) {
		expect(() => definePluginCommands(reportsRef, { [key]: spec })).toThrow(
			'Invalid command tree key',
		)
	}
	expect(
		definePluginCommands(reportsRef, {
			input: { output: spec, dispose: spec },
			catalog: { 'read-note': spec, map: spec, dup: spec },
		}).catalog['read-note'].name,
	).toBe('catalog.read-note')
})
