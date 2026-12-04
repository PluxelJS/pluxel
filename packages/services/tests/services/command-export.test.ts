import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, rm, readFile, writeFile, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import type { AddressInfo } from 'node:net'
import { promisify } from 'node:util'
import { nodeHttpBatchRpcResponse } from 'capnweb'
import { BasePlugin, parsePluginNodeAddress, Plugin } from '@pluxel/core'
import { createHost } from '@pluxel/host'
import { createScriptScope } from '@pluxel/agent-sdk/host'
import { Result } from '@pluxel/commands'
import {
	compileCommandExports,
	discoverCommandManifest,
	sanitizeCommandRpcError,
} from '@pluxel/commands/capnweb'
import { writeCommandPackage, createCommandManifest } from '@pluxel/commands/sdk'
import { Type, obj } from '@pluxel/commands/typebox'
import {
	Commands,
	commands,
	selectCommandExports,
	type CommandCatalogSnapshot,
	type CommandExportRule,
} from '@pluxel/services/commands'
import { bindCommandCaller, createContext } from '@pluxel/services/permissions'
import { expect, it } from 'vitest'

@Plugin({ forkable: true })
class Reports extends BasePlugin {
	init() {
		const directory = this.ctx.service(Commands)
		directory.register({
			name: 'read',
			description: 'Read a report',
			input: obj({ id: Type.String() }),
			output: obj({ text: Type.String() }),
			executeAs: (subjectKey, { id }) =>
				id === 'private'
					? Result.err({ code: 'FORBIDDEN', message: 'Private report' })
					: Result.ok({ text: subjectKey + '/' + id }),
		})
		directory.register({
			name: 'size',
			description: 'Measure a report',
			input: obj({ text: Type.String() }),
			output: Type.Integer(),
			execute: ({ text }) => Result.ok(text.length),
		})
		directory.register({
			name: 'erase',
			description: 'Delete a report',
			input: obj({}),
			output: Type.Null(),
			execute: () => Result.ok(null),
		})
	}
}

it('uses a package generated from the script snapshot to pipeline calls to a real Host', async () => {
	await using host = await createHost({
		plugins: [{ plugin: Reports, autoStart: true }],
		services: [commands()],
	})
	await host.start()
	await using scope = createScriptScope({ ctx: host.ctx })
	const catalog = scope.sdk.ctx.service(Commands)
	const scheme = 'Bearer'
	const credential = scheme + ' test-reader'
	const common = { node: Reports.nodeAddress(), group: 'reports' }
	const audiences = {
		reader: [{ ...common, members: { read: 'read', size: 'size' } }],
		operator: [{ ...common, members: { read: 'read', size: 'size', erase: 'erase' } }],
	}
	type Audience = keyof typeof audiences
	const sessions = new Map<string, { subjectKey: string; audience: Audience }>([
		[credential, { subjectKey: 'job:reader', audience: 'reader' }],
	])
	const exportsFor = (audience: Audience) =>
		selectCommandExports(catalog.snapshot(), audiences[audience])
	const publication = await compileCommandExports(exportsFor('operator'), { discovery: true })
	const readerReview = {
		authentication: scheme,
		audience: 'reader',
		manifest: await createCommandManifest(exportsFor('reader')),
	}

	const root = await mkdtemp(join(tmpdir(), 'pluxel-host-command-package-'))
	const out = join(root, 'node_modules/app-commands')
	const calls: string[] = []
	let posts = 0
	const server = createServer((req, res) => {
		const session = sessions.get(req.headers.authorization ?? '')
		if (!session) {
			res.writeHead(401).end()
			return
		}
		posts++
		const invoke = bindCommandCaller(catalog, createContext(session.subjectKey))
		const target = publication.openSession(
			(command, input, { signal }) => {
				calls.push(command.name)
				return invoke(command, input, { signal })
			},
			{
				current: () =>
					sessions.get(req.headers.authorization!) === session ? exportsFor(session.audience) : {},
			},
		)
		void nodeHttpBatchRpcResponse(req, res, target, { onSendError: sanitizeCommandRpcError })
	})
	try {
		await writeCommandPackage(exportsFor('reader'), { name: 'app-commands', out })
		const manifest = JSON.parse(await readFile(join(out, 'package.json'), 'utf8'))
		const published = JSON.parse(
			await readFile(join(out, manifest.exports['./commands.json']), 'utf8'),
		)
		expect(published).toEqual(readerReview.manifest)
		expect(
			published.commands.map((entry: { access: { kind: string } }) => entry.access.kind),
		).toEqual(['caller', 'plain'])
		expect(await readFile(join(out, manifest.types), 'utf8')).toContain('Requires a bound caller.')
		expect(published.commands.map((entry: { method: string }) => entry.method)).toEqual([
			'read',
			'size',
		])
		const require = createRequire(import.meta.url)
		await symlink(
			dirname(dirname(require.resolve('capnweb'))),
			join(root, 'node_modules/capnweb'),
			'dir',
		)
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
		const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
		const anonymous = await fetch(url)
		expect(anonymous.status).toBe(401)
		const visible = await discoverCommandManifest(
			new Request(url, { headers: { Authorization: credential } }),
		)
		expect(visible).toEqual(readerReview.manifest)
		await writeFile(
			join(root, 'consumer.mts'),
			`
import { newHttpBatchRpcSession } from 'capnweb'
import type { AppCommands } from 'app-commands'
const request = () => new Request(${JSON.stringify(url)}, {headers:{Authorization:${JSON.stringify(credential)}}})
async function measure(id: string): Promise<number> {
	using api = newHttpBatchRpcSession<AppCommands>(request())
	const reports = api.reports
	using first = reports.read({ id })
	return await reports.size({ text: first.text })
}
console.log(String(await measure('weekly')))
try { await measure('private') } catch (error) { console.log((error as { commandFailure: { code: string } }).commandFailure.code) }
using api = newHttpBatchRpcSession<AppCommands>(request())
const reports = api.reports
try {
	// @ts-expect-error The operator method is absent from the reader SDK.
	await reports.erase({})
} catch { console.log('unavailable') }

`,
		)
		await promisify(execFile)(
			process.execPath,
			[
				join(dirname(require.resolve('typescript/package.json')), 'bin/tsc'),
				'--module',
				'nodenext',
				'--target',
				'esnext',
				'--strict',
				'--skipLibCheck',
				'--noEmit',
				'consumer.mts',
			],
			{ cwd: root },
		)
		const { stdout } = await promisify(execFile)(process.execPath, ['consumer.mts'], { cwd: root })
		expect(stdout.trim().split('\n')).toEqual([
			String('job:reader/weekly'.length),
			'FORBIDDEN',
			'unavailable',
		])
		expect(posts).toBe(4)
		expect(calls).toEqual(['read', 'size', 'read'])
	} finally {
		server.closeAllConnections()
		await new Promise<void>((done) => server.close(() => done()))
		await rm(root, { recursive: true, force: true })
	}
})

it('rejects invalid export rules even when the selected node is offline', () => {
	const empty: CommandCatalogSnapshot = Object.freeze({
		revision: 0,
		descriptors: Object.freeze([]),
	})
	expect(() =>
		selectCommandExports(empty, [{ node: Reports.nodeAddress(), group: '   ', members: '*' }]),
	).toThrow('group')
	expect(() =>
		selectCommandExports(empty, [
			{ node: Reports.nodeAddress(), group: 'reports', members: { '': 'read' } },
		]),
	).toThrow('nonempty')
})

it('selects exact nodes and fork aliases from published and reordered snapshots', async () => {
	const regions = ['east', 'west', 'north', 'south', 'central', 'coast']
	const forkGroups = regions.map((region) => 'fork_' + region)
	await using host = await createHost({
		plugins: [
			{
				plugin: Reports,
				autoStart: true,
				forks: Object.fromEntries(regions.map((region) => [region, { autoStart: true }])),
			},
		],
		services: [commands()],
		document: false,
	})
	await host.start()
	const directory = host.ctx.service(Commands)
	const snapshot = directory.snapshot()
	const west = Reports.nodeAddress('west')
	const rules = [
		{ node: Reports.nodeAddress(), group: 'home', members: '*' },
		{ node: west, group: 'west', members: { daily: 'read', ignored: 'missing' } },
		{ node: Reports.nodeAddress('offline'), group: 'offline', members: '*' },
		{ forksOf: Reports.address(), groupPrefix: 'fork_', members: { length: 'size' } },
	] satisfies CommandExportRule[]
	const selected = selectCommandExports(snapshot, rules)
	expect(Object.keys(selected).sort()).toEqual(['home', 'west', ...forkGroups].sort())
	expect(Object.keys(selected.home!)).toEqual(['erase', 'read', 'size'])
	expect(selected.west).toEqual({
		daily: expect.objectContaining({ node: parsePluginNodeAddress(west), name: 'read' }),
	})
	expect(selected.fork_east).toEqual({
		length: expect.objectContaining({
			node: parsePluginNodeAddress(Reports.nodeAddress('east')),
			name: 'size',
		}),
	})
	const external = Object.freeze({
		...snapshot,
		descriptors: Object.freeze(snapshot.descriptors.toReversed()),
	})
	expect(selectCommandExports(external, rules)).toEqual(selected)

	await host.stopNode(west)
	expect(Object.keys(selectCommandExports(directory.snapshot(), rules)).sort()).toEqual(
		['home', ...forkGroups.filter((group) => group !== 'fork_west')].sort(),
	)
	expect(selectCommandExports(snapshot, rules)).toEqual(selected)
})
