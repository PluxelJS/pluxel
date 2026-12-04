import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { newHttpBatchRpcSession, nodeHttpBatchRpcResponse, RpcStub, type RpcTarget } from 'capnweb'
import { afterEach, describe, expect, it } from 'vitest'
import { Result, type CommandFailure } from '../src/index'
import {
	compileCommandExports,
	discoverCommandManifest,
	readCommandFailure,
	sanitizeCommandRpcError,
	type CommandExportPublication,
	type CommandExports,
} from '../src/capnweb'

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
	node: { id: 'A' },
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
const original = { notes: { read, count } }
let published: CommandExports<{ id: string }> = original
const calls: string[] = []
function target(publication: CommandExportPublication<{ id: string }>, actor: string) {
	return publication.openSession(
		async (command, input) => {
			calls.push(command.name)
			if (command.name === count.name) return Result.ok((input as { text: string }).text.length)
			const id = (input as { id: string }).id
			if (id === 'missing')
				return Result.err({
					code: 'REJECTED',
					reason: 'not_found',
					message: 'Missing note',
					cause: new Error('private diagnostic'),
				})
			if (id === 'unsafe') return Result.ok({ text: { map: 'unprojectable' } })
			if (id === 'invalid')
				return Result.err({
					code: 'INPUT_VALIDATION',
					message: 'Invalid id',
					issues: [{ message: 'unknown', path: ['id'] }],
				})
			return Result.ok({ text: actor + id })
		},
		{ current: () => published },
	)
}
afterEach(() => {
	published = original
	calls.length = 0
})

describe('native command capabilities', () => {
	it('serves native method chains in a single POST and rejects downstream dependencies on error', async () => {
		const publication = await compileCommandExports(original)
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
				using rpc = newHttpBatchRpcSession<Api>(url)
				const notes = rpc.notes
				using report = notes.read({ id })
				return await notes.count({ text: report.text })
			}
			expect(await chain('a')).toBe(7)
			expect(posts).toBe(1)
			expect(calls.splice(0)).toEqual(['note.read', 'note.count'])
			const error = await chain('missing').catch((e) => e)
			expect(readCommandFailure(error)).toEqual({
				code: 'REJECTED',
				message: 'Missing note',
				reason: 'not_found',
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
		const publication = await compileCommandExports(original)
		using rpc = new RpcStub(
			publication.openSession(
				async (command) => {
					calls.push(command.name)
					started.resolve()
					await release.promise
					return Result.ok({ text: 'ready' })
				},
				{ current: () => published },
			) as unknown as Api,
		)
		const notes = rpc.notes
		using first = notes.read({ id: 'weekly' })
		const next = notes.count({ text: first.text }).then(
			(): undefined => undefined,
			(error) => readCommandFailure(error),
		)
		await started.promise
		published = { notes: { read } }
		release.resolve()
		expect(await next).toMatchObject({ code: 'COMMAND_NOT_FOUND' })
		expect(calls).toEqual(['note.read'])
	})

	it('pins the member of cached capabilities and checks current access on every admission', async () => {
		using rpc = new RpcStub(
			target(await compileCommandExports(original), 'alice:') as unknown as Api,
		)
		using notes = await rpc.notes
		expect(await notes.read({ id: 'a' })).toEqual({ text: 'alice:a' })
		published = { notes: { read: { ...read, access: { kind: 'caller' } } } }
		await expect(notes.read({ id: 'a' })).rejects.toMatchObject({
			commandFailure: { code: 'PUBLICATION_GONE' },
		})
		published = { notes: { read: { ...read, node: { id: 'B' } } } }
		await expect(notes.read({ id: 'a' })).rejects.toMatchObject({
			commandFailure: { code: 'PUBLICATION_GONE' },
		})
		published = { notes: {} }
		await expect(notes.read({ id: 'a' })).rejects.toMatchObject({
			commandFailure: { code: 'COMMAND_NOT_FOUND' },
		})
		expect(calls).toEqual(['note.read'])
	})
	it('rejects names and output fields that the native stub cannot project', async () => {
		for (const name of ['constructor', 'dup', 'map', 'onRpcBroken', 'catch', 'finally'])
			await expect(compileCommandExports({ notes: { [name]: read } })).rejects.toThrow(
				/Unusable Cap’n Web method/,
			)
		await expect(
			compileCommandExports({ notes: { read: { ...read, outputSchema: object('then') } } }),
		).rejects.toThrow(/notes.read.output.then/)
		using rpc = new RpcStub(
			target(await compileCommandExports(original), 'session:') as unknown as Api,
		)
		using notes = await rpc.notes
		await expect(notes.read({ id: 'unsafe' })).rejects.toMatchObject({
			commandFailure: { code: 'OUTPUT_ENCODING' },
		})
		const error = await notes.read({ id: 'invalid' }).catch((e) => e)
		expect(readCommandFailure(error)).toMatchObject({
			code: 'INPUT_VALIDATION',
			issues: [{ path: ['id'] }],
		})
	})
	it('keeps other errors intact and validates untrusted failure fields', () => {
		for (const failure of [
			null,
			{},
			{ code: 'UNKNOWN', message: 'x' },
			{ code: 'REJECTED', message: 'x' },
			{ code: 'INPUT_VALIDATION', message: 'x', issues: [{ message: 'x', path: [{}] }] },
		])
			expect(readCommandFailure({ commandFailure: failure })).toBeUndefined()
		expect(readCommandFailure(new Error('transport'))).toBeUndefined()
		const failure: CommandFailure = {
			code: 'DEPENDENCY',
			message: 'Unavailable',
			cause: new Error('private'),
		}
		expect(readCommandFailure({ commandFailure: failure })).toEqual({
			code: 'DEPENDENCY',
			message: 'Command dependency unavailable',
		})
	})
})

it('publishes authorized metadata and rejects a stale digest before calling business code', async () => {
	const publication = await compileCommandExports(original, { discovery: true })
	const server = createServer((req, res) => {
		const sessionRoot = publication.openSession(
			async () => {
				calls.push('called')
				return Result.ok({ text: 'ok' })
			},
			{
				current: () => ({ notes: { read } }),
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
		expect(visible.commands.map(({ method }) => method)).toEqual(['read'])
		expect(visible.digest).not.toBe(publication.manifest.digest)
		await expect(invokeWithDigest(publication.manifest.digest)).rejects.toMatchObject({
			commandFailure: { code: 'PUBLICATION_GONE', expectedDigest: visible.digest },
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

it('logs resolver errors privately, handles missing groups, and releases in-flight work on disposal', async () => {
	const publication = await compileCommandExports(original)
	const entered = Promise.withResolvers<void>()
	const faults: unknown[] = []
	let resolution: () => CommandExports<{ id: string }> = () => original
	type DisposableApi = Api & Disposable
	const root = publication.openSession(
		async (_command, _input, { signal }) => {
			entered.resolve()
			await new Promise<void>((_resolve, reject) => {
				signal.addEventListener('abort', () => reject(signal.reason), { once: true })
			})
			return Result.ok({ text: 'finished' })
		},
		{
			current: () => resolution(),
			onError: (error) => faults.push(error),
		},
	) as DisposableApi
	const notes = root.notes
	resolution = () => ({ notes: undefined }) as unknown as typeof original
	expect(() => root.notes).toThrow(
		expect.objectContaining({
			commandFailure: { code: 'COMMAND_NOT_FOUND', message: 'Command is unavailable' },
		}),
	)
	const cause = new Error('private resolver diagnostic')
	resolution = () => {
		throw cause
	}
	await expect(notes.read({ id: 'a' })).rejects.toMatchObject({
		commandFailure: { code: 'INTERNAL', message: 'Command failed' },
	})
	expect(faults).toEqual([cause])
	resolution = () => original
	const call = notes.read({ id: 'a' })
	await entered.promise
	root[Symbol.dispose]()
	await expect(call).rejects.toMatchObject({ commandFailure: { code: 'ABORTED' } })
})
