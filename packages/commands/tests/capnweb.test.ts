import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { newHttpBatchRpcSession, nodeHttpBatchRpcResponse, RpcStub, type RpcTarget } from 'capnweb'
import { TaggedError } from 'better-result'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommandRejectedError, DependencyError, InputValidationError, Result } from '../src/index'
import {
	createCommandEndpoint,
	discoverCommandManifest,
	readCommandFailure,
	sanitizeCommandRpcError,
	type CommandEndpoint,
} from '../src/capnweb'
import {
	executeCommandApi,
	type CommandApi,
	type CommandApiDefinition,
	type CommandApiDirectory,
} from '../src/static-api'
import { staticApi } from './fixtures/static-api'

interface Api extends RpcTarget {
	readonly notes: Notes
}
interface Notes extends RpcTarget {
	read(input: { id: string }): Promise<{ text: string }>
	count(input: { text: string }): Promise<number>
}
const string = { type: 'string' }
const object = (key: string) => ({
	type: 'object',
	properties: { [key]: string },
	required: [key],
	additionalProperties: false,
})
const read = {
	name: 'note.read',
	description: 'Read a note.',
	inputSchema: object('id'),
	outputSchema: object('text'),
}
const count = {
	...read,
	name: 'note.count',
	inputSchema: object('text'),
	outputSchema: { type: 'number' },
}
const original = staticApi({ notes: { read, count } })
let allowCount = true
function directory(
	execute: (
		name: string,
		input: unknown,
		options: { signal: AbortSignal },
	) => ReturnType<CommandApiDirectory<unknown>[typeof executeCommandApi]>,
): CommandApiDirectory<unknown> {
	return {
		[executeCommandApi](command: CommandApiDefinition, input, options) {
			return execute((command as CommandApiDefinition & { name: string }).name, input, options)
		},
	}
}
const calls: string[] = []
class MissingNote extends TaggedError('missing_note')<{
	readonly message: string
	readonly id: string
	readonly cause: unknown
}> {
	override readonly name = 'MissingNote'
	readonly code = 'missing_note'
}
function target(endpoint: CommandEndpoint<CommandApi>, actor: string) {
	return endpoint.openSession(
		directory(async (name, input) => {
			calls.push(name)
			if (name === count.name) return Result.ok((input as { text: string }).text.length)
			const id = (input as { id: string }).id
			if (id === 'missing')
				return Result.err(
					new MissingNote({
						message: 'Missing note',
						id,
						cause: new Error('private diagnostic'),
					}),
				)
			if (id === 'unsafe-details')
				return Result.err(
					new CommandRejectedError({
						reason: 'unsafe',
						message: 'Unsafe details',
						details: { map: 'unprojectable' },
					}),
				)
			if (id === 'dependency')
				return Result.err(new DependencyError({ message: 'private', cause: new Error('private') }))
			if (id === 'unsafe') return Result.ok({ text: { map: 'unprojectable' } })
			if (id === 'invalid')
				return Result.err(
					new InputValidationError({
						message: 'Invalid id',
						issues: [{ message: 'unknown', path: ['id'] }],
					}),
				)
			return Result.ok({ text: actor + id })
		}),
		{ allow: ({ path }) => path.at(-1) !== 'count' || allowCount },
	)
}
afterEach(() => {
	allowCount = true
	calls.length = 0
})

describe('native command capabilities', () => {
	it('serves native method chains in a single POST and rejects downstream dependencies on error', async () => {
		const publication = await createCommandEndpoint(
			staticApi({ admin: { notes: { read, count } } }),
		)
		let posts = 0
		const server = createServer((req, res) => {
			posts++
			void nodeHttpBatchRpcResponse(req, res, target(publication, 'actor:'), {
				onSendError: sanitizeCommandRpcError,
			})
		})
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		try {
			const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
			async function chain(id: string) {
				using rpc = newHttpBatchRpcSession<RpcTarget & { readonly admin: Api }>(url)
				using notes = rpc.admin.notes.dup()
				using report = notes.read({ id })
				return await notes.count({ text: report.text })
			}
			expect(await chain('a')).toBe(7)
			expect(posts).toBe(1)
			expect(calls.splice(0)).toEqual(['note.read', 'note.count'])
			const error = await chain('missing').catch((e) => e)
			expect(readCommandFailure(error)).toEqual({
				_tag: 'CommandDomainError',
				message: 'Missing note',
				reason: 'missing_note',
				details: { id: 'missing' },
			})
			expect(calls).toEqual(['note.read'])
			expect(posts).toBe(2)
		} finally {
			server.closeAllConnections()
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			)
		}
	})

	it('rechecks exposure after a pipelined dependency settles', async () => {
		const started = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const publication = await createCommandEndpoint(original)
		using rpc = new RpcStub(
			publication.openSession(
				directory(async (name) => {
					calls.push(name)
					started.resolve()
					await release.promise
					return Result.ok({ text: 'ready' })
				}),
				{ allow: ({ path }) => path.at(-1) !== 'count' || allowCount },
			) as unknown as Api,
		)
		const notes = rpc.notes
		using first = notes.read({ id: 'weekly' })
		const next = notes.count({ text: first.text }).then(
			(): undefined => undefined,
			(error) => readCommandFailure(error),
		)
		await started.promise
		allowCount = false
		release.resolve()
		expect(await next).toMatchObject({ _tag: 'CommandNotFoundError' })
		expect(calls).toEqual(['note.read'])
	})

	it('rejects names and output fields that the native stub cannot project', async () => {
		for (const name of ['constructor', 'dup', 'map', 'onRpcBroken', 'catch', 'finally'])
			await expect(createCommandEndpoint(staticApi({ notes: { [name]: read } }))).rejects.toThrow(
				/Unusable Cap’n Web method/,
			)
		await expect(
			createCommandEndpoint(
				staticApi({ notes: { read: { ...read, outputSchema: object('then') } } }),
			),
		).rejects.toThrow(/notes.read.output.then/)
		using rpc = new RpcStub(
			target(await createCommandEndpoint(original), 'session:') as unknown as Api,
		)
		using notes = await rpc.notes
		await expect(notes.read({ id: 'unsafe' })).rejects.toMatchObject({
			commandFailure: { _tag: 'OutputEncodingError' },
		})
		await expect(notes.read({ id: 'unsafe-details' })).rejects.toMatchObject({
			commandFailure: { _tag: 'OutputEncodingError' },
		})
		expect(readCommandFailure(await notes.read({ id: 'dependency' }).catch((e) => e))).toEqual({
			_tag: 'DependencyError',
			message: 'Command dependency unavailable',
		})
		const error = await notes.read({ id: 'invalid' }).catch((e) => e)
		expect(readCommandFailure(error)).toMatchObject({
			_tag: 'InputValidationError',
			issues: [{ path: ['id'] }],
		})
	})
	it('keeps other errors intact and validates untrusted failure fields', () => {
		for (const failure of [
			null,
			{},
			{ _tag: 'UnknownError', message: 'x' },
			{ _tag: 'CommandRejectedError', message: 'x' },
			{ _tag: 'InputValidationError', message: 'x', issues: [{ message: 'x', path: [{}] }] },
			{ _tag: 'ContextRequiredError', message: 'x', missing: [] },
		])
			expect(readCommandFailure({ commandFailure: failure })).toBeUndefined()
		expect(readCommandFailure(new Error('transport'))).toBeUndefined()
	})
})

it('publishes authorized metadata and rejects a stale digest before calling business code', async () => {
	const publication = await createCommandEndpoint(original, { discovery: true })
	const server = createServer((req, res) => {
		const sessionRoot = publication.openSession(
			directory(async () => {
				calls.push('called')
				return Result.ok({ text: 'ok' })
			}),
			{
				allow: ({ path }) => path.at(-1) === 'read',
				expectedDigest: String(req.headers['x-pluxel-command-digest'] ?? '') || undefined,
			},
		)
		void nodeHttpBatchRpcResponse(req, res, sessionRoot, { onSendError: sanitizeCommandRpcError })
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	try {
		const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
		const visible = await discoverCommandManifest(new Request(url))
		expect(visible.commands.map(({ path }) => path.at(-1))).toEqual(['read'])
		expect(visible.digest).not.toBe(publication.manifest.digest)
		await expect(invokeWithDigest(publication.manifest.digest)).rejects.toMatchObject({
			commandFailure: { _tag: 'PublicationGoneError', expectedDigest: visible.digest },
		})
		expect(calls).toEqual([])
		await expect(invokeWithDigest(visible.digest)).resolves.toMatchObject({ text: 'ok' })
		expect(calls).toEqual(['called'])

		async function invokeWithDigest(digest: string) {
			using rpc = newHttpBatchRpcSession<Api>(
				new Request(url, { headers: { 'X-Pluxel-Command-Digest': digest } }),
			)
			const notes = rpc.notes
			return await notes.read({ id: 'a' })
		}
	} finally {
		server.closeAllConnections()
		await server[Symbol.asyncDispose]()
	}
})

it('logs resolver errors privately, rejects disallowed commands, and releases in-flight work on disposal', async () => {
	const publication = await createCommandEndpoint(original)
	let entered = Promise.withResolvers<void>()
	const faults: unknown[] = []
	let allow = () => true
	type DisposableApi = Api & Disposable
	const root = publication.openSession(
		directory(async (_command, _input, { signal }) => {
			entered.resolve()
			await new Promise<void>((_resolve, reject) => {
				signal.addEventListener('abort', () => reject(signal.reason), { once: true })
			})
			return Result.ok({ text: 'finished' })
		}),
		{
			allow: () => allow(),
			onError: (error) => faults.push(error),
		},
	) as unknown as DisposableApi
	const notes = root.notes
	allow = () => false
	await expect(notes.read({ id: 'a' })).rejects.toMatchObject({
		commandFailure: { _tag: 'CommandNotFoundError', message: 'Command is unavailable' },
	})
	const cause = new Error('private resolver diagnostic')
	allow = () => {
		throw cause
	}
	await expect(notes.read({ id: 'a' })).rejects.toMatchObject({
		commandFailure: { _tag: 'InternalCommandError', message: 'Command failed' },
	})
	expect(faults).toEqual([cause])
	allow = () => true
	const group = root.notes as Notes & Disposable
	const groupCall = group.read({ id: 'group' })
	await entered.promise
	group[Symbol.dispose]()
	await expect(groupCall).rejects.toMatchObject({ commandFailure: { _tag: 'AbortedError' } })
	entered = Promise.withResolvers<void>()
	const call = notes.read({ id: 'session' })
	await entered.promise
	root[Symbol.dispose]()
	await expect(call).rejects.toMatchObject({ commandFailure: { _tag: 'AbortedError' } })
})

it('retries the session digest after a rejected hash calculation', async () => {
	const publication = await createCommandEndpoint(original, { discovery: true })
	const allow = ({ path }: { path: readonly string[] }) => path.at(-1) === 'read'
	using discovery = publication.openSession(
		directory(async () => Result.ok(null)),
		{ allow },
	)
	const { digest } = await discovery.describeCommands()
	using session = publication.openSession(
		directory(async () => Result.ok({ text: 'ready' })),
		{
			allow,
			expectedDigest: digest,
		},
	) as unknown as Api & Disposable
	const failure = new Error('Digest unavailable')
	const hash = vi.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(failure)
	try {
		using notes = session.notes as Notes & Disposable
		await expect(notes.read({ id: 'a' })).rejects.toBe(failure)
		await expect(notes.read({ id: 'b' })).resolves.toEqual({ text: 'ready' })
	} finally {
		hash.mockRestore()
	}
})
