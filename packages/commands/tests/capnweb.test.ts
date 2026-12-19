import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import {
	DEFAULT_MAX_DEPTH,
	newHttpBatchRpcSession,
	nodeHttpBatchRpcResponse,
	RpcPromise,
	RpcStub,
} from 'capnweb'
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { createCoreContextHost } from '@pluxel/core/host'
import { createCoreInternalTestHost } from '@pluxel/core/internal/test'
import { TaggedError } from 'better-result'
import { afterEach, describe, expect, expectTypeOf, it } from 'vitest'
import { CommandRejectedError, DependencyError, Result } from '../src/index'
import { assertDataField, maxWireDepth, reservedOutputFields } from '../src/adapters/rpc-schema'
import {
	commandDigestHeader,
	createCommandClient,
	discoverCommandManifest,
	openCapnwebSession,
	readCommandFailure,
	sanitizeCommandRpcError,
	type CommandApiErrors,
	type CommandGatewayCatalogRpc,
	type CommandGatewayRpc,
} from '../src/capnweb'
import {
	Commands,
	commands,
	createCommandGateway,
	defineCommandApi,
	defineCommandSpec,
	definePluginCommands,
	type CommandGatewayOptions,
} from '../src/pluxel'
import { Type } from '../src/typebox'

class MissingNote extends TaggedError('missing_note')<{
	readonly message: string
	readonly id: string
	readonly cause: unknown
}> {
	override readonly name = 'MissingNote'
	readonly code = 'missing_note'
}

const calls: string[] = []
let readOverride:
	| ((id: string, signal: AbortSignal) => Promise<Result<unknown, any>> | Result<unknown, any>)
	| undefined

@Plugin()
class CapnwebDemoPlugin extends BasePlugin {
	override init() {
		this.ctx.service(Commands).register(demoCommands, {
			notes: {
				read: async ({ id }, { signal }) => {
					calls.push('notes.read')
					if (readOverride) return (await readOverride(id, signal)) as never
					if (id === 'missing') {
						return Result.err(
							new MissingNote({
								message: 'Missing note',
								id,
								cause: new Error('private diagnostic'),
							}),
						)
					}
					if (id === 'rate-limited') {
						return Result.err(
							new CommandRejectedError({
								reason: 'rate_limited',
								message: 'Slow down',
								details: { retryAfter: 30 },
							}),
						)
					}
					if (id === 'unsafe-details') {
						return Result.err(
							new CommandRejectedError({
								reason: 'unsafe',
								message: 'Unsafe details',
								details: { map: 'unprojectable' },
							}),
						)
					}
					if (id === 'dependency') {
						return Result.err(
							new DependencyError({ message: 'private', cause: new Error('private') }),
						)
					}
					return Result.ok({ text: `actor:${id}` })
				},
				count: ({ text }) => {
					calls.push('notes.count')
					return Result.ok(text.length)
				},
				raw: ({ mode }) => {
					calls.push('notes.raw')
					if (mode === 'unsafe') return Result.ok({ nested: { map: 'unprojectable' } })
					return Result.ok({ ok: true })
				},
			},
			users: {
				list: () => {
					calls.push('users.list')
					return Result.ok([
						{ id: 'u1', name: 'Alice' },
						{ id: 'u2', name: 'Bob' },
						{ id: 'u3', name: 'Carol' },
					])
				},
				profile: ({ id }) => {
					calls.push(`users.profile:${id}`)
					return Result.ok({ id, badge: `badge-${id}` })
				},
			},
			catalog: ({ key }) => {
				calls.push('catalog')
				return Result.ok({ echoed: key })
			},
			ops: {
				map: ({ value }) => {
					calls.push('ops.map')
					return Result.ok({ mapped: value.toUpperCase() })
				},
				dup: ({ value }) => {
					calls.push('ops.dup')
					return Result.ok({ duped: `${value}:${value}` })
				},
				'read-note': ({ id }) => {
					calls.push('ops.read-note')
					return Result.ok({ id, ok: true })
				},
			},
		})
	}
}

const demoRef = definePluginRef<CapnwebDemoPlugin>()

const demoCommands = definePluginCommands(demoRef, {
	notes: {
		read: defineCommandSpec({
			description: 'Read a note by id.',
			input: Type.Object({ id: Type.String({ minLength: 1 }) }),
			output: Type.Object({ text: Type.String() }),
			annotations: { effect: 'read' },
			errors: [MissingNote],
		}),
		count: defineCommandSpec({
			description: 'Count characters in note text.',
			input: Type.Object({ text: Type.String() }),
			output: Type.Integer(),
			annotations: { effect: 'read' },
		}),
		raw: defineCommandSpec({
			description: 'Return raw JSON payload.',
			input: Type.Object({ mode: Type.String() }),
			output: Type.Unknown(),
			annotations: { effect: 'read' },
		}),
	},
	users: {
		list: defineCommandSpec({
			description: 'List active users.',
			input: Type.Object({}),
			output: Type.Array(Type.Object({ id: Type.String(), name: Type.String() })),
			annotations: { effect: 'read' },
		}),
		profile: defineCommandSpec({
			description: 'Load profile badge for a user.',
			input: Type.Object({ id: Type.String() }),
			output: Type.Object({ id: Type.String(), badge: Type.String() }),
			annotations: { effect: 'read' },
		}),
	},
	catalog: defineCommandSpec({
		description: 'Command deliberately named catalog.',
		input: Type.Object({ key: Type.String() }),
		output: Type.Object({ echoed: Type.String() }),
		annotations: { effect: 'read' },
	}),
	ops: {
		map: defineCommandSpec({
			description: 'Command segment named map.',
			input: Type.Object({ value: Type.String() }),
			output: Type.Object({ mapped: Type.String() }),
			annotations: { effect: 'read' },
		}),
		dup: defineCommandSpec({
			description: 'Command segment named dup.',
			input: Type.Object({ value: Type.String() }),
			output: Type.Object({ duped: Type.String() }),
			annotations: { effect: 'read' },
		}),
		'read-note': defineCommandSpec({
			description: 'Hyphenated command segment.',
			input: Type.Object({ id: Type.String() }),
			output: Type.Object({ id: Type.String(), ok: Type.Boolean() }),
			annotations: { effect: 'read' },
		}),
	},
})

const appApi = defineCommandApi({
	notes: demoCommands.notes,
	users: demoCommands.users,
	catalog: demoCommands.catalog,
	ops: demoCommands.ops,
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

async function withBatchServer(
	createSession: (req: import('node:http').IncomingMessage) => unknown,
	run: (info: { url: string; getPosts: () => number }) => Promise<void>,
) {
	let posts = 0
	const server = createServer((req, res) => {
		posts++
		void nodeHttpBatchRpcResponse(req, res, createSession(req), {
			onSendError: sanitizeCommandRpcError,
		})
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	try {
		const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
		await run({ url, getPosts: () => posts })
	} finally {
		server.closeAllConnections()
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		)
	}
}

afterEach(() => {
	calls.length = 0
	readOverride = undefined
})

describe('Cap’n Web single-invoke gateway', () => {
	it('pipelines note.text and .map() array projection in 1 HTTP POST batch, skips downstream on upstream error, and supports Promise.allSettled partial failures', async () => {
		await using host = createCommandsHost()
		await host.start(CapnwebDemoPlugin)
		const directory = host.ctx.service(Commands)
		const gateway = await createCommandGateway(appApi, { catalog: true })

		await withBatchServer(
			() => openCapnwebSession(gateway, directory),
			async ({ url, getPosts }) => {
				// 1) Pipelining note.text in 1 HTTP POST
				{
					using stub = newHttpBatchRpcSession<CommandGatewayRpc>(url)
					const client = createCommandClient<typeof appApi>(stub)
					expect(client).toBe(stub)
					using note = client.invoke('notes.read', { id: 'a' })
					const length = await client.invoke('notes.count', { text: note.text })
					expect(length).toBe('actor:a'.length)
				}
				expect(getPosts()).toBe(1)
				expect(calls.splice(0)).toEqual(['notes.read', 'notes.count'])

				// 2) Remote array .map() projection in 1 HTTP POST
				{
					using stub = newHttpBatchRpcSession<CommandGatewayRpc>(url)
					const client = createCommandClient<typeof appApi>(stub)
					using users = client.invoke('users.list', {})
					const profiles = await users.map((user) =>
						client.invoke('users.profile', { id: user.id }),
					)
					expect(profiles).toEqual([
						{ id: 'u1', badge: 'badge-u1' },
						{ id: 'u2', badge: 'badge-u2' },
						{ id: 'u3', badge: 'badge-u3' },
					])
				}
				expect(getPosts()).toBe(2)
				expect(calls.splice(0)).toEqual([
					'users.list',
					'users.profile:u1',
					'users.profile:u2',
					'users.profile:u3',
				])

				// 3) Upstream rejection -> 0 downstream handler calls
				{
					using stub = newHttpBatchRpcSession<CommandGatewayRpc>(url)
					const client = createCommandClient<typeof appApi>(stub)
					using note = client.invoke('notes.read', { id: 'missing' })
					const error = await client.invoke('notes.count', { text: note.text }).catch((e) => e)
					const failure = readCommandFailure(error)
					expect(failure).toEqual({
						path: 'notes.read',
						_tag: 'CommandRejectedError',
						reason: 'missing_note',
						message: 'Missing note',
						details: { id: 'missing' },
					} satisfies CommandApiErrors<typeof appApi>['notes.read'])
				}
				expect(getPosts()).toBe(3)
				expect(calls.splice(0)).toEqual(['notes.read'])

				// 4) Independent Promise.allSettled partial failure in 1 HTTP POST
				{
					using stub = newHttpBatchRpcSession<CommandGatewayRpc>(url)
					const client = createCommandClient<typeof appApi>(stub)
					const [good, bad, adHoc] = await Promise.allSettled([
						client.invoke('notes.read', { id: 'ok' }),
						client.invoke('notes.read', { id: 'missing' }),
						client.invoke('notes.read', { id: 'rate-limited' }),
					])
					expect(good).toEqual({ status: 'fulfilled', value: { text: 'actor:ok' } })
					expect(bad.status).toBe('rejected')
					expect(adHoc.status).toBe('rejected')
					const declared = readCommandFailure(bad.status === 'rejected' ? bad.reason : undefined)
					const generic = readCommandFailure(adHoc.status === 'rejected' ? adHoc.reason : undefined)
					// Unified wire envelope: declared TaggedError and ad-hoc CommandRejectedError share _tag.
					expect(declared?._tag).toBe('CommandRejectedError')
					expect(generic?._tag).toBe('CommandRejectedError')
					expect(declared).toEqual({
						path: 'notes.read',
						_tag: 'CommandRejectedError',
						reason: 'missing_note',
						message: 'Missing note',
						details: { id: 'missing' },
					})
					expect(generic).toEqual({
						path: 'notes.read',
						_tag: 'CommandRejectedError',
						reason: 'rate_limited',
						message: 'Slow down',
						details: { retryAfter: 30 },
					})
				}
				expect(getPosts()).toBe(4)
				expect(calls.splice(0)).toEqual(['notes.read', 'notes.read', 'notes.read'])
			},
		)
	})

	it('attributes a downstream rejection to its public mount across an HTTP pipeline', async () => {
		await using host = createCommandsHost()
		await host.start(CapnwebDemoPlugin)
		const directory = host.ctx.service(Commands)
		const api = defineCommandApi({
			resolve: demoCommands.ops['read-note'],
			library: { fetch: demoCommands.notes.read },
		})
		const gateway = await createCommandGateway(api)
		await withBatchServer(
			() => openCapnwebSession(gateway, directory),
			async ({ url, getPosts }) => {
				using rpc = createCommandClient<typeof api>(newHttpBatchRpcSession<CommandGatewayRpc>(url))
				using ref = rpc.invoke('resolve', { id: 'missing' })
				const error = await rpc.invoke('library.fetch', { id: ref.id }).catch((e: unknown) => e)
				expect(readCommandFailure(error)).toMatchObject({
					path: 'library.fetch',
					_tag: 'CommandRejectedError',
					reason: 'missing_note',
				})
				expect(getPosts()).toBe(1)
				expect(calls).toEqual(['ops.read-note', 'notes.read'])
			},
		)
	})

	it('fetches independent catalog projections together and uses a fresh batch after a decision', async () => {
		await using host = createCommandsHost()
		const directory = host.ctx.service(Commands)
		const gateway = await createCommandGateway(appApi, { catalog: true })
		await withBatchServer(
			() => openCapnwebSession(gateway, directory),
			async ({ url, getPosts }) => {
				using rpc = createCommandClient<typeof appApi>(
					newHttpBatchRpcSession<CommandGatewayCatalogRpc>(url),
				)
				const paths = ['notes.read']
				const [types, manifest, matches, details] = await Promise.all([
					rpc.catalog.declarations({ paths }),
					rpc.catalog.manifest(),
					rpc.catalog.search({ query: 'notes.read', limit: 1 }),
					rpc.catalog.get({ paths }),
				])
				expect(getPosts()).toBe(1)
				expect(types.digest).toBe(manifest.digest)
				expect(types.declarations).toContain('"notes.read"')
				expect(details).toMatchObject([{ status: 'ok', path: 'notes.read' }])
				expect(matches.items[0]?.path).toBe('notes.read')

				using next = newHttpBatchRpcSession<CommandGatewayCatalogRpc>(url)
				const selected = await next.catalog.get({ paths: matches.items.map((item) => item.path) })
				expect(selected).toEqual(details)
				expect(getPosts()).toBe(2)
				expect(calls).toEqual([])
			},
		)
	})

	it('supports segments named catalog, map, dup, and read-note cleanly alongside orthogonal catalog RPC', async () => {
		await using host = createCommandsHost()
		await host.start(CapnwebDemoPlugin)
		const directory = host.ctx.service(Commands)
		const gateway = await createCommandGateway(appApi, { catalog: true })

		await withBatchServer(
			() => openCapnwebSession(gateway, directory),
			async ({ url, getPosts }) => {
				using stub = newHttpBatchRpcSession<CommandGatewayCatalogRpc>(url)
				const client = createCommandClient<typeof appApi>(stub)
				expect(client).toBe(stub)
				const [catRes, mapRes, dupRes, hyphenRes, manifest] = await Promise.all([
					client.invoke('catalog', { key: 'k1' }),
					client.invoke('ops.map', { value: 'hello' }),
					client.invoke('ops.dup', { value: 'hi' }),
					client.invoke('ops.read-note', { id: 'n9' }),
					client.catalog.manifest(),
				])
				expect(catRes).toEqual({ echoed: 'k1' })
				expect(mapRes).toEqual({ mapped: 'HELLO' })
				expect(dupRes).toEqual({ duped: 'hi:hi' })
				expect(hyphenRes).toEqual({ id: 'n9', ok: true })
				expect(manifest.digest).toBe(gateway.manifest.digest)
				expect(getPosts()).toBe(1)
			},
		)
	})

	it('requires a definite catalog configuration to infer discovery on the session', async () => {
		await using host = createCommandsHost()
		const directory = host.ctx.service(Commands)
		const optional: CommandGatewayOptions<true> = {}
		const gateway = await createCommandGateway(appApi, optional)
		using session = openCapnwebSession(gateway, directory)
		expectTypeOf(session).not.toHaveProperty('catalog')
		expect('catalog' in session).toBe(false)

		for (const catalog of [false, true]) {
			const configured = await createCommandGateway(appApi, { catalog })
			using target = openCapnwebSession(configured, directory)
			expectTypeOf(target).not.toHaveProperty('catalog')
			expect('catalog' in target).toBe(catalog)
		}
	})

	it('isolates sandbox sessions with catalog: false and rejects catalog: true when gateway compiled without catalog', async () => {
		await using host = createCommandsHost()
		await host.start(CapnwebDemoPlugin)
		const directory = host.ctx.service(Commands)

		const plainGateway = await createCommandGateway(appApi)
		expect(plainGateway.catalog).toBeUndefined()
		expect(() => openCapnwebSession(plainGateway, directory, { catalog: true as never })).toThrow(
			expect.objectContaining({
				_tag: 'CommandConfigError',
				details: { field: 'catalog' },
			}),
		)

		const catalogGateway = await createCommandGateway(appApi, { catalog: true })
		expect(catalogGateway.catalog).toBeDefined()

		using sandboxTarget = openCapnwebSession(catalogGateway, directory, { catalog: false })
		expect('catalog' in sandboxTarget).toBe(false)
		using sandbox = createCommandClient<typeof appApi>(new RpcStub(sandboxTarget))
		expectTypeOf(sandbox).not.toHaveProperty('catalog')
		expectTypeOf(sandbox.dup).returns.not.toHaveProperty('catalog')
		expect(Object.getOwnPropertyNames(Object.getPrototypeOf(sandboxTarget))).toEqual([
			'constructor',
			'invoke',
		])

		await withBatchServer(
			() => openCapnwebSession(catalogGateway, directory, { catalog: false }),
			async ({ url }) => {
				await expect(discoverCommandManifest(new Request(url))).rejects.toThrow(/.+/)
				using stub = newHttpBatchRpcSession<CommandGatewayRpc>(url)
				const client = createCommandClient<typeof appApi>(stub)
				expect(await client.invoke('notes.read', { id: 'sandbox' })).toEqual({
					text: 'actor:sandbox',
				})
			},
		)
	})

	it('covers every prototype string key of RpcPromise and RpcStub in reservedOutputFields, matches DEFAULT_MAX_DEPTH, and rejects unsafe output fields', async () => {
		expect(maxWireDepth).toBe(DEFAULT_MAX_DEPTH)
		for (const proto of [RpcPromise.prototype, RpcStub.prototype]) {
			for (const key of Object.getOwnPropertyNames(proto)) {
				expect(() => assertDataField(key, 'output', true)).toThrow(/cannot project/)
				if (key in Object.prototype) continue
				expect(reservedOutputFields.has(key)).toBe(true)
			}
		}

		// Schema-time rejection for reserved output fields
		const badSpec = defineCommandSpec({
			description: 'Bad output schema.',
			input: Type.Object({}),
			// oxlint-disable-next-line unicorn/no-thenable -- intentionally tests rejection of reserved `then` output field
			output: Type.Object({ then: Type.String() }),
			annotations: { effect: 'read' },
		})
		const badDefs = definePluginCommands(demoRef, { bad: badSpec })
		await expect(createCommandGateway(defineCommandApi({ bad: badDefs.bad }))).rejects.toThrow(
			/bad\.output\.then/,
		)

		// Runtime rejection for unprojectable output or failure details
		await using host = createCommandsHost()
		await host.start(CapnwebDemoPlugin)
		const directory = host.ctx.service(Commands)
		const gateway = await createCommandGateway(appApi)
		using rpc = createCommandClient<typeof appApi>(
			new RpcStub(openCapnwebSession(gateway, directory)),
		)

		await expect(rpc.invoke('notes.raw', { mode: 'unsafe' })).rejects.toMatchObject({
			commandFailure: { path: 'notes.raw', _tag: 'OutputEncodingError' },
		})
		await expect(rpc.invoke('notes.read', { id: 'unsafe-details' })).rejects.toMatchObject({
			commandFailure: { path: 'notes.read', _tag: 'OutputEncodingError' },
		})
		expect(
			readCommandFailure(await rpc.invoke('notes.read', { id: 'dependency' }).catch((e) => e)),
		).toEqual({
			path: 'notes.read',
			_tag: 'DependencyError',
			message: 'Command dependency unavailable',
		})
		const validationError = await rpc.invoke('notes.read', { id: '' }).catch((e) => e)
		expect(readCommandFailure(validationError)).toMatchObject({
			path: 'notes.read',
			_tag: 'InputValidationError',
			issues: [{ path: ['id'] }],
		})
	})

	it('uses the public gateway path and leaves business data inside details', async () => {
		await using host = createCommandsHost()
		await host.start(CapnwebDemoPlugin)
		const gateway = await createCommandGateway(
			defineCommandApi({ library: { fetch: demoCommands.notes.read } }),
		)
		const rejection = Object.assign(
			new CommandRejectedError({
				reason: 'unavailable',
				message: 'Unavailable',
				details: { path: 'weekly.md' },
			}),
			{ path: 'private.implementation' },
		)
		readOverride = () => Result.err(rejection)
		const result = await gateway.invoke(host.ctx.service(Commands), 'library.fetch', {
			id: 'weekly',
		})
		expect(result.isErr() && result.error).toEqual({
			path: 'library.fetch',
			_tag: 'CommandRejectedError',
			reason: 'unavailable',
			message: 'Unavailable',
			details: { path: 'weekly.md' },
		})
	})

	it('validates untrusted failure shapes and sanitizes arbitrary RPC errors', () => {
		for (const failure of [
			null,
			{},
			{ _tag: 'UnknownError', message: 'x' },
			{ _tag: 'ForbiddenError', message: 'x', path: 'invalid..path' },
			{ _tag: 'ForbiddenError', message: 'x', path: ['notes', 'read'] },
			{ _tag: 'CommandDomainError', reason: 'missing', message: 'x' },
			{ _tag: 'CommandRejectedError', message: 'x' },
			{ _tag: 'CommandRejectedError', reason: 'NotSnake', message: 'x' },
			{ _tag: 'InputValidationError', message: 'x', issues: [{ message: 'x', path: [{}] }] },
			{ _tag: 'ContextRequiredError', message: 'x', missing: [] },
		]) {
			expect(readCommandFailure({ commandFailure: failure })).toBeUndefined()
		}
		expect(readCommandFailure(new Error('transport'))).toBeUndefined()

		const withoutDetails = {
			commandFailure: {
				_tag: 'CommandRejectedError',
				path: 'notes.read',
				reason: 'missing_note',
				message: 'Missing',
			},
		}
		expect(readCommandFailure(withoutDetails)).toEqual(withoutDetails.commandFailure)

		const raw = new Error('secret database password')
		const sanitized = sanitizeCommandRpcError(raw)
		expect(sanitized.message).toBe('Command request failed')
		expect(sanitized.stack).toBeUndefined()

		const publicErr = Object.assign(new Error('Missing'), {
			commandFailure: {
				_tag: 'CommandRejectedError',
				reason: 'missing_note',
				message: 'Missing',
				details: { id: 'n1' },
			},
		})
		const preserved = sanitizeCommandRpcError(publicErr)
		expect(readCommandFailure(preserved)).toEqual({
			_tag: 'CommandRejectedError',
			reason: 'missing_note',
			message: 'Missing',
			details: { id: 'n1' },
		})
	})

	it('enforces expectedDigest before calling handlers, logs internal faults privately, and aborts in-flight calls on session dispose', async () => {
		await using host = createCommandsHost()
		await host.start(CapnwebDemoPlugin)
		const directory = host.ctx.service(Commands)
		const gateway = await createCommandGateway(appApi, { catalog: true })

		await withBatchServer(
			(req) =>
				openCapnwebSession(gateway, directory, {
					expectedDigest: String(req.headers[commandDigestHeader.toLowerCase()] ?? '') || undefined,
				}),
			async ({ url }) => {
				const manifest = await discoverCommandManifest(new Request(url))
				expect(manifest.digest).toBe(gateway.manifest.digest)

				// Wrong digest rejected before handler runs
				{
					using stub = newHttpBatchRpcSession<CommandGatewayRpc>(
						new Request(url, { headers: { [commandDigestHeader]: '0'.repeat(64) } }),
					)
					const client = createCommandClient<typeof appApi>(stub)
					await expect(client.invoke('notes.read', { id: 'a' })).rejects.toMatchObject({
						commandFailure: {
							_tag: 'PublicationGoneError',
							expectedDigest: gateway.manifest.digest,
						},
					})
					expect(calls).toEqual([])
				}

				// Matching digest executes normally
				{
					using stub = newHttpBatchRpcSession<CommandGatewayRpc>(
						new Request(url, { headers: { [commandDigestHeader]: manifest.digest } }),
					)
					const client = createCommandClient<typeof appApi>(stub)
					await expect(client.invoke('notes.read', { id: 'a' })).resolves.toEqual({
						text: 'actor:a',
					})
					expect(calls.splice(0)).toEqual(['notes.read'])
				}
			},
		)

		// Unknown path returns CommandNotFoundError
		{
			using session = openCapnwebSession(gateway, directory)
			for (const path of ['notes.does_not_exist', 'bad path']) {
				const error = await session.invoke(path, {}).catch((e: unknown) => e)
				const failure = readCommandFailure(error)
				expect(failure?._tag).toBe('CommandNotFoundError')
				expect(failure).not.toHaveProperty('path')
			}
		}

		// onError logs directory faults privately while returning sanitized InternalCommandError
		const faults: unknown[] = []
		const cause = new Error('private directory crash')
		const brokenDirectory = {
			execute() {
				throw cause
			},
		} as unknown as Commands
		{
			using session = openCapnwebSession(gateway, brokenDirectory, {
				onError: (err) => faults.push(err),
			})
			await expect(session.invoke('notes.read', { id: 'a' })).rejects.toMatchObject({
				commandFailure: {
					path: 'notes.read',
					_tag: 'InternalCommandError',
					message: 'Command failed',
				},
			})
			expect(faults).toEqual([cause])
		}

		// Session disposal aborts in-flight work with AbortedError and rejects subsequent calls
		const entered = Promise.withResolvers<void>()
		readOverride = async (_id, signal) => {
			entered.resolve()
			await new Promise<void>((_resolve, reject) => {
				signal.addEventListener('abort', () => reject(signal.reason), { once: true })
			})
			return Result.ok({ text: 'never' })
		}
		const session = openCapnwebSession(gateway, directory)
		const inFlight = session.invoke('notes.read', { id: 'slow' })
		await entered.promise
		session[Symbol.dispose]()
		await expect(inFlight).rejects.toMatchObject({
			commandFailure: { path: 'notes.read', _tag: 'AbortedError' },
		})
		await expect(session.invoke('notes.read', { id: 'after' })).rejects.toMatchObject({
			commandFailure: { _tag: 'AbortedError' },
		})
	})

	it('enforces strict option validation on createCommandGateway and openCapnwebSession and isolates internal catalog TypeErrors', async () => {
		await expect(createCommandGateway(appApi, { discovery: true } as never)).rejects.toMatchObject({
			_tag: 'CommandConfigError',
			details: { field: 'discovery' },
		})

		const gatewayNoCatalog = await createCommandGateway(appApi)
		const gatewayWithCatalog = await createCommandGateway(appApi, { catalog: true })
		await using host = createCommandsHost()
		const directory = host.ctx.service(Commands)

		expect(() =>
			// @ts-expect-error catalog: true is disallowed at compile time when gateway has no catalog
			openCapnwebSession(gatewayNoCatalog, directory, { catalog: true }),
		).toThrow(
			expect.objectContaining({ _tag: 'CommandConfigError', details: { field: 'catalog' } }),
		)

		expect(() =>
			openCapnwebSession(gatewayWithCatalog, directory, { allow: ['notes.read'] } as never),
		).toThrow(expect.objectContaining({ _tag: 'CommandConfigError', details: { field: 'allow' } }))

		expect(() =>
			openCapnwebSession(gatewayWithCatalog, directory, { catalog: 'yes' as never }),
		).toThrow(
			expect.objectContaining({ _tag: 'CommandConfigError', details: { field: 'catalog' } }),
		)

		// Internal TypeError inside catalog implementation must be logged privately via onError,
		// not misclassified as client invalid_catalog_query.
		const internalErrors: unknown[] = []
		const internalBoom = new TypeError('secret internal catalog bug')
		const faultyGateway: typeof gatewayWithCatalog = {
			...gatewayWithCatalog,
			catalog: {
				...gatewayWithCatalog.catalog,
				search() {
					throw internalBoom
				},
			},
		}
		using rpc = new RpcStub(
			openCapnwebSession(faultyGateway, directory, {
				onError: (err) => internalErrors.push(err),
			}),
		)
		const error = await rpc.catalog.search({ query: 'notes' }).catch((e: unknown) => e)
		expect(readCommandFailure(error)).toEqual({
			_tag: 'InternalCommandError',
			message: 'Command failed',
		})
		expect(internalErrors).toEqual([internalBoom])
	})
})
