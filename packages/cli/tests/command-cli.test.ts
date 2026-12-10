import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { nodeHttpBatchRpcResponse, RpcTarget } from 'capnweb'
import { BasePlugin, Plugin } from '@pluxel/core'
import { createCommandManifest } from '@pluxel/commands/manifest'
import { Type } from '@pluxel/commands/typebox'
import { defineCommandApi, defineCommandSpec, definePluginCommands } from '@pluxel/commands/pluxel'
import { expect, it } from 'vitest'

const exec = promisify(execFile)
const bin = fileURLToPath(new URL('../bin/pluxel.mjs', import.meta.url))

@Plugin()
export class NotesPlugin extends BasePlugin {}
const noteCommands = definePluginCommands(NotesPlugin, {
	read: defineCommandSpec({
		description: 'Read note',
		input: Type.Object({ id: Type.String() }),
		output: Type.String(),
	}),
})
const appApi = defineCommandApi({
	admin: { notes: noteCommands },
	read: noteCommands.read,
})

it('reads the generated package from the calling project and invokes the shown shortcut through the CLI executable', async ({
	signal,
}) => {
	const cwd = await mkdtemp(join(tmpdir(), 'pluxel-public-cli-'))
	const calls: unknown[] = []
	class Notes extends RpcTarget {
		read(input: { id: string }) {
			calls.push(input)
			return input.id
		}
	}
	class Admin extends RpcTarget {
		get notes() {
			return new Notes()
		}
	}
	class Api extends Notes {
		get admin() {
			return new Admin()
		}
	}
	const server = createServer((req, res) => {
		if (req.headers.authorization !== 'integration-test') {
			res.writeHead(403).end()
			return
		}
		void nodeHttpBatchRpcResponse(req, res, new Api())
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	try {
		const directory = join(cwd, 'node_modules/notes-contract')
		await mkdir(directory, { recursive: true })
		await writeFile(
			join(directory, 'package.json'),
			JSON.stringify({ name: 'notes-contract', exports: { './commands.json': './commands.json' } }),
		)
		await writeFile(
			join(directory, 'commands.json'),
			JSON.stringify(await createCommandManifest(appApi)),
		)
		await writeFile(
			join(cwd, 'shortcuts.json'),
			JSON.stringify([
				{ route: 'note', path: ['admin', 'notes', 'read'], cli: { positionals: ['id'] } },
			]),
		)
		await writeFile(
			join(cwd, 'headers.json'),
			JSON.stringify({ authorization: 'integration-test' }),
		)
		const base = [
			'cmd',
			'--contract',
			'notes-contract/commands.json',
			'--shortcuts',
			'shortcuts.json',
		]
		const run = (args: string[]) => exec(process.execPath, [bin, ...args], { cwd, signal })
		const root = await run(['--help'])
		const catalog = await run([...base, '--help'])
		const shortcut = await run([...base, '--help', 'note'])
		expect(root.stdout).toMatch(/\bcmd\b/)
		expect(catalog.stdout).toContain('admin notes read --id <string>')
		expect(catalog.stdout).toContain('read --id <string>')
		expect(shortcut.stdout).toContain('note <id>')
		const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
		const { stdout, stderr } = await run([
			...base,
			'--endpoint',
			endpoint,
			'--headers',
			'headers.json',
			'note',
			'one',
		])
		expect(stderr).toBe('')
		expect(JSON.parse(stdout)).toBe('one')
		await expect(run([...base, 'note', 'two'])).rejects.toMatchObject({
			code: 1,
			stderr: expect.stringContaining('--endpoint'),
		})
		expect(calls).toEqual([{ id: 'one' }])
		const environment = {
			...process.env,
			PLUXEL_CMD_CONTRACT: 'notes-contract/commands.json',
			PLUXEL_CMD_ENDPOINT: endpoint,
		}
		const envRun = (args: string[]) =>
			exec(process.execPath, [bin, 'cmd', ...args], { cwd, env: environment, signal })
		const localHelp = await envRun(['admin', 'notes', 'read', '--help'])
		expect(localHelp.stdout).toContain('admin notes read --id')
		await writeFile(join(cwd, 'input.json'), JSON.stringify({ id: 'from-file' }))
		const fromFile = await envRun([
			'--headers',
			'headers.json',
			'--input-file',
			'input.json',
			'admin',
			'notes',
			'read',
		])
		expect(fromFile.stdout).toBe('"from-file"\n')
		await expect(
			envRun(['--json', '--headers', 'headers.json', 'admin', 'notes', 'read']),
		).rejects.toMatchObject({
			code: 1,
			stderr: expect.stringContaining('"_tag":"InputValidationError"'),
		})
		await writeFile(join(cwd, 'bad-headers.json'), '{"authorization":"private-token-data"')
		const malformed = await envRun([
			'--headers',
			'bad-headers.json',
			'admin',
			'notes',
			'read',
			'--id=two',
		]).catch((error) => error)
		expect(malformed.stderr).toContain('--headers expects')
		expect(malformed.stderr).not.toContain('private-token-data')
		await writeFile(
			join(cwd, 'large-headers.json'),
			JSON.stringify({ authorization: 'x'.repeat(16 * 1024) }),
		)
		await expect(
			envRun(['--headers', 'large-headers.json', 'admin', 'notes', 'read', '--id=two']),
		).rejects.toMatchObject({
			code: 1,
			stderr: expect.stringContaining('16 KiB'),
		})
		const rootCall = await envRun(['--headers', 'headers.json', 'read', '--id=weekly'])
		expect(rootCall.stdout).toBe('"weekly"\n')
		expect(calls).toEqual([{ id: 'one' }, { id: 'from-file' }, { id: 'weekly' }])
	} finally {
		await server[Symbol.asyncDispose]()
		await rm(cwd, { recursive: true, force: true })
	}
}, 30_000)
