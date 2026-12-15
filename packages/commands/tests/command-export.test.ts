import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { newHttpBatchRpcSession, nodeHttpBatchRpcResponse, RpcStub } from 'capnweb'
import { BasePlugin, Plugin } from '@pluxel/core'
import { Result, TaggedError } from '@pluxel/core/better-result'
import { createCoreContextHost } from '@pluxel/core/host'
import { createCoreInternalTestHost } from '@pluxel/core/internal/test'
import { expect, expectTypeOf, it } from 'vitest'
import {
	createCommandEndpoint,
	discoverCommandManifest,
	readCommandFailure,
	sanitizeCommandRpcError,
	type CapnwebCommandApi,
	type CapnwebCommandErrors,
} from '../src/capnweb'
import { createCommandManifest } from '../src/manifest'
import { projectCommandTools } from '../src/mcp'
import {
	Commands,
	commands,
	defineCallContext,
	defineCommandApi,
	defineCommandSpec,
	definePluginCommands,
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
		})
	}
}

const reportCommands = definePluginCommands(Reports, {
	read: defineCommandSpec({
		description: 'Read a project report',
		input: Type.Object({
			project: Type.String(),
			/** A label included in the returned report text. */
			label: Type.Optional(Type.String()),
		}),
		output: Type.Object({ text: Type.String() }),
		context: { reader: reportReader },
		errors: [ProjectNotFound],
	}),
	size: defineCommandSpec({
		description: 'Measure report text',
		input: Type.Object({ text: Type.String() }),
		output: Type.Integer(),
	}),
	erase: defineCommandSpec({
		description: 'Delete a report',
		input: Type.Object({}),
		output: Type.Null(),
	}),
})

const appApi = defineCommandApi({
	admin: { reports: reportCommands },
	ping: reportCommands.size,
})
type AppCommands = CapnwebCommandApi<typeof appApi>
type AppCommandErrors = CapnwebCommandErrors<typeof appApi>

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

it('compiles before starting the Host and pipelines contextual calls through nested groups and root commands', async () => {
	const endpoint = await createCommandEndpoint(appApi, { discovery: true })
	expect(endpoint.manifest).toEqual(await createCommandManifest(appApi))
	expect(endpoint.manifest.commands.find(({ path }) => path.at(-1) === 'read')).toMatchObject({
		path: ['admin', 'reports', 'read'],
		requiredContexts: ['reports.reader'],
	})

	await using host = createCommandsHost()
	const directory = host.ctx.service(Commands)
	const context = [reportReader.of('job:reader')]
	const allow: NonNullable<Parameters<typeof endpoint.openSession>[1]>['allow'] = ({ path }) =>
		path.at(-1) !== 'erase'

	using local = new RpcStub(endpoint.openSession(directory, { context, allow }))
	await expect(local.admin.reports.read({ project: 'weekly' })).rejects.toMatchObject({
		commandFailure: { _tag: 'CommandNotFoundError' },
	})
	await host.start(Reports)
	using target = endpoint.openSession(directory, { context, allow })
	using localReports = target.admin.reports
	await expect(localReports.read({ project: 'weekly' })).resolves.toEqual({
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
		const sessionTarget = endpoint.openSession(directory, { context, allow })
		void nodeHttpBatchRpcResponse(req, res, sessionTarget, { onSendError: sanitizeCommandRpcError })
	})
	try {
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
		const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
		const request = () => new Request(url, { headers: { Authorization: credential } })
		const anonymous = await fetch(url)
		expect(anonymous.status).toBe(401)
		const manifest = await discoverCommandManifest(request())
		expect(manifest.commands.map(({ path }) => path)).toEqual([
			['admin', 'reports', 'read'],
			['admin', 'reports', 'size'],
			['ping'],
		])
		expect(
			projectCommandTools(manifest).find(({ tool }) => tool.name === 'admin_reports_read'),
		).toMatchObject({
			path: ['admin', 'reports', 'read'],
			tool: { inputSchema: { required: ['project'] } },
		})

		async function measure(project: string) {
			using api = newHttpBatchRpcSession<AppCommands>(request())
			using reports = api.admin.reports.dup()
			using first = reports.read({ project })
			return await api.ping({ text: first.text })
		}
		await expect(measure('weekly')).resolves.toBe('job:reader/weekly'.length)
		expect(posts).toBe(2)

		const failure = readCommandFailure<AppCommandErrors['admin']['reports']['read']>(
			await measure('missing').catch((error: unknown) => error),
		)
		if (failure?._tag !== 'CommandDomainError' || failure.reason !== 'project_not_found')
			throw new Error('Expected a ProjectNotFound failure')
		expectTypeOf(failure.details.project).toEqualTypeOf<string>()
		expect(failure.details.project).toBe('missing')
		expect(posts).toBe(3)

		await expect(local.admin.reports.erase({})).rejects.toMatchObject({
			commandFailure: { _tag: 'CommandNotFoundError' },
		})
		using reports = await local.admin.reports
		await expect(reports.read({ project: 'weekly' })).resolves.toMatchObject({
			text: 'job:reader/weekly',
		})
		await host.remove(Reports).commit()
		await expect(reports.read({ project: 'weekly' })).rejects.toMatchObject({
			commandFailure: { _tag: 'CommandNotFoundError' },
		})
		expect(await local.describeCommands()).toEqual(manifest)
		await host.start(Reports)
		await expect(reports.read({ project: 'weekly' })).resolves.toMatchObject({
			text: 'job:reader/weekly',
		})
	} finally {
		server.closeAllConnections()
		await server[Symbol.asyncDispose]()
	}
})

it('validates the static publication without a running Host', async () => {
	expect(() =>
		defineCommandApi({
			get reports(): typeof reportCommands {
				throw new Error('Command API getters must not run')
			},
		}),
	).toThrow('enumerable data property')
	expect(() => defineCommandApi({ reports: {} })).toThrow('at least one command')
	await expect(
		createCommandEndpoint(defineCommandApi({ reports: { '': reportCommands.read } })),
	).rejects.toThrow('Unusable Cap’n Web method')
})

it('validates a pure spec before binding a Plugin or invoking a domain constructor', () => {
	const input = Type.Object({})
	const output = Type.Null()
	const options = { description: 'Valid command', input, output }
	class Reserved extends TaggedError('InputValidationError')<{ message: string }> {}
	class WireEnvelope extends TaggedError('CommandDomainError')<{ message: string }> {}
	for (const error of [Reserved, WireEnvelope]) {
		expect(() => defineCommandSpec({ ...options, errors: [error] })).toThrow(
			'Reserved command error tag',
		)
	}
	expect(() => defineCommandSpec({ ...options, errors: [Error] } as never)).toThrow(
		'derived from TaggedError',
	)
	expect(() => defineCommandSpec({ ...options, description: '  ' })).toThrow('Command description')
	expect(() => defineCommandSpec({ description: 'Missing input', output } as never)).toThrow(
		'explicit input schema',
	)
	expect(() => defineCommandSpec({ description: 'Missing output', input } as never)).toThrow(
		'explicit output schema',
	)
	expect(() =>
		defineCommandSpec({ ...options, context: { signal: reportReader } } as never),
	).toThrow('Invalid command context property signal')
	expect(() => defineCommandSpec({ ...options, context: { reader: {} } } as never)).toThrow(
		'Invalid command context property reader',
	)
	class RequiredArgument extends TaggedError('required_argument')<{ message: string }> {
		override readonly name = 'RequiredArgument'
		readonly code = 'required_argument'

		constructor(value: string) {
			super({ message: value.trim() })
		}
	}
	const spec = defineCommandSpec({ ...options, errors: [RequiredArgument] })
	for (const key of ['', 'a.b', 'a b', 'a\nb']) {
		expect(() => definePluginCommands(Reports, { [key]: spec })).toThrow('Invalid command tree key')
	}
	expect(
		definePluginCommands(Reports, { input: { output: spec, dispose: spec } }).input.dispose.name,
	).toBe('input.dispose')
})
