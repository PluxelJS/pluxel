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
import { ForbiddenError, Result } from '@pluxel/commands'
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
	defineCommandContext,
	defineCommands,
	selectCommandExports,
	type CommandCatalogSnapshot,
	type CommandExportRule,
} from '@pluxel/services/commands'
import { expect, it } from 'vitest'

const reportReader = defineCommandContext<string>('reports.reader', {
	validate(value) {
		if (typeof value !== 'string') throw new TypeError('Expected a reader identifier')
	},
})

@Plugin({ forkable: true })
class Reports extends BasePlugin {
	init() {
		this.ctx.service(Commands).register(reportCommands, {
			read: ({ id }, { reader }) =>
				id === 'private'
					? Result.err(new ForbiddenError({ message: 'Private report' }))
					: Result.ok({ text: reader + '/' + id }),
			size: ({ text }) => Result.ok(text.length),
			erase: () => Result.ok(null),
		})
	}
}

const reportCommands = defineCommands.plugin(Reports, {
	read: {
		description: 'Read a report',
		input: obj({ id: Type.String() }),
		output: obj({ text: Type.String() }),
		context: { reader: reportReader },
	},
	size: {
		description: 'Measure a report',
		input: obj({ text: Type.String() }),
		output: Type.Integer(),
	},
	erase: {
		description: 'Delete a report',
		input: obj({}),
		output: Type.Null(),
	},
})

it('uses a package generated from static definitions to pipeline calls to a real Host', async () => {
	const readerExports = selectCommandExports([
		{ group: 'reports', members: { read: reportCommands.read, size: reportCommands.size } },
	])
	const offlineManifest = await createCommandManifest(readerExports)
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
		const context = [reportReader.of(session.subjectKey)]
		const target = publication.openSession(
			(command, input, { signal }) => {
				calls.push(command.name)
				return catalog.execute(command, input, { signal, context })
			},
			{
				current: () =>
					sessions.get(req.headers.authorization!) === session ? exportsFor(session.audience) : {},
			},
		)
		void nodeHttpBatchRpcResponse(req, res, target, { onSendError: sanitizeCommandRpcError })
	})
	try {
		await writeCommandPackage(readerExports, { name: 'app-commands', out })
		const manifest = JSON.parse(await readFile(join(out, 'package.json'), 'utf8'))
		const published = JSON.parse(
			await readFile(join(out, manifest.exports['./commands.json']), 'utf8'),
		)
		expect(published).toEqual(offlineManifest)
		expect(offlineManifest).toEqual(readerReview.manifest)
		expect(
			published.commands.map(
				(entry: { requiredContexts?: readonly string[] }) => entry.requiredContexts,
			),
		).toEqual([['reports.reader'], undefined])
		expect(await readFile(join(out, manifest.types), 'utf8')).toContain(
			'Requires context: reports.reader',
		)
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
try { await measure('private') } catch (error) { console.log((error as { commandFailure: { _tag: string } }).commandFailure._tag) }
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
			'ForbiddenError',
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

it('selects a static command group and a particular fork before a Host starts', async () => {
	const west = Reports.nodeAddress('west')
	const selected = selectCommandExports([
		{ group: 'reports', members: reportCommands },
		{ group: 'regional', members: { measure: reportCommands.size.on(west) } },
	])
	expect(Object.keys(selected.reports!).sort()).toEqual(['erase', 'read', 'size'])
	expect(selected.regional?.measure).toMatchObject({
		node: parsePluginNodeAddress(west),
		name: 'size',
	})
	const manifest = await createCommandManifest(selected)
	expect(manifest.commands.find(({ method }) => method === 'read')?.requiredContexts).toEqual([
		'reports.reader',
	])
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
