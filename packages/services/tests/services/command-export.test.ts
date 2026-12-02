import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, rm, readFile, writeFile, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import type { AddressInfo } from 'node:net'
import { promisify } from 'node:util'
import { nodeHttpBatchRpcResponse } from 'capnweb'
import { BasePlugin, Plugin } from '@pluxel/core'
import { createHost } from '@pluxel/host'
import { createScriptScope } from '@pluxel/agent-sdk/host'
import { Result } from '@pluxel/commands'
import { compileCommandExports, sanitizeCommandRpcError } from '@pluxel/commands/capnweb'
import { writeCommandPackage } from '@pluxel/commands/sdk'
import { Type, obj } from '@pluxel/commands/typebox'
import {
	Commands,
	commands,
	selectCommandExports,
	type CommandCatalogSnapshot,
} from '@pluxel/services/commands'
import { createContext } from '@pluxel/services/permissions'
import { expect, it } from 'vitest'

@Plugin()
class Reports extends BasePlugin {
	init() {
		const directory = this.ctx.service(Commands)
		directory.register({
			name: 'read',
			description: 'Read a report',
			input: obj({ id: Type.String() }),
			output: obj({ text: Type.String() }),
			execute: ({ id }, { permissionContext }) =>
				id === 'private'
					? Result.err({ code: 'FORBIDDEN', message: 'Private report' })
					: Result.ok({ text: permissionContext.subjectKey + '/' + id }),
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
	// This fixture's deployment selects two public methods. The third stays local.
	function select(snapshot: CommandCatalogSnapshot) {
		return selectCommandExports(snapshot, [
			{
				node: Reports.nodeAddress(),
				group: 'reports',
				members: { read: 'read', size: 'size' },
			},
		])
	}
	const publication = await compileCommandExports(select(catalog.snapshot()))

	const root = await mkdtemp(join(tmpdir(), 'pluxel-host-command-package-'))
	const out = join(root, 'node_modules/app-commands')
	const calls: string[] = []
	let posts = 0
	const server = createServer((req, res) => {
		posts++
		const permissionContext = createContext('job:reader')
		const target = publication.openSession(
			(command, input, { signal }) => {
				calls.push(command.name)
				return catalog.execute(command, input, { permissionContext, signal })
			},
			{ current: () => select(catalog.snapshot()) },
		)
		void nodeHttpBatchRpcResponse(req, res, target, { onSendError: sanitizeCommandRpcError })
	})
	try {
		await writeCommandPackage(select(catalog.snapshot()), { name: 'app-commands', out })
		const manifest = JSON.parse(await readFile(join(out, 'package.json'), 'utf8'))
		const published = JSON.parse(
			await readFile(join(out, manifest.exports['./commands.json']), 'utf8'),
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
		await writeFile(
			join(root, 'consumer.mts'),
			`
import { newHttpBatchRpcSession } from 'capnweb'
import type { AppCommands } from 'app-commands'
async function measure(id: string): Promise<number> {
	using api = newHttpBatchRpcSession<AppCommands>(${JSON.stringify(url)})
	using reports = api.reports()
	using first = reports.read({ id })
	return await reports.size({ text: first.text })
}
console.log(String(await measure('weekly')))
try { await measure('private') } catch (error) { console.log((error as { commandFailure: { code: string } }).commandFailure.code) }
using api = newHttpBatchRpcSession<AppCommands>(${JSON.stringify(url)})
using reports = api.reports()
try {
	// @ts-expect-error The deployment keeps this method private.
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
		expect(posts).toBe(3)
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
