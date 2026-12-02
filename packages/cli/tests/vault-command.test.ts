import { execFile } from 'node:child_process'
import { mkdtemp, readFile, stat, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const run = promisify(execFile)
const cli = resolve(import.meta.dirname, '../dist/cli.mjs')

it('provisions and rotates an external-key-only mount and inspects a sealed export', async () => {
	const cwd = await mkdtemp(join(tmpdir(), 'pluxel-vault-cli-'))
	const env = { ...process.env, PLUXEL_VAULT_DEPLOY_IDENTITY: '' }
	const command = (...args: string[]) =>
		run(process.execPath, [cli, 'vault', ...args], { cwd, env })
	const owner = 'package:@fixture/vault::Bot'
	const secret = 'local-fixture-private-material'
	try {
		const generated = await command('keygen', '--identity-file', 'identity.agekey')
		const { publicKey, envName } = JSON.parse(generated.stdout)
		expect(envName).toBe('PLUXEL_VAULT_DEPLOY_IDENTITY')
		expect(generated.stdout).not.toContain('AGE-SECRET-KEY')
		const identity = await readFile(join(cwd, 'identity.agekey'), 'utf8')
		expect(identity.trim()).toMatch(/^AGE-SECRET-KEY/)
		const mount = [
			'--mount',
			'./vault',
			'--external-identity-only',
			'--identity-file',
			'identity.agekey',
		] as const
		const scope = ['--owner', owner, '--namespace', 'chat'] as const
		await writeFile(join(cwd, 'seed.json'), JSON.stringify({ token: secret }))
		await command('kv', 'set', 'token', ...mount, ...scope, '--file', 'seed.json')
		await expect(stat(join(cwd, 'vault/identity.agekey'))).rejects.toMatchObject({ code: 'ENOENT' })
		const listing = await command('kv', 'list', ...mount, ...scope)
		expect(JSON.parse(listing.stdout)).toEqual(['token'])
		const metadata = await command('kv', 'get', 'token', ...mount, ...scope)
		expect(metadata.stdout).not.toContain(secret)
		await command('rotate-dek', ...mount)
		const verification = await command('verify', ...mount)
		expect(JSON.parse(verification.stdout)).toEqual({
			namespaces: 1,
			blobs: 0,
		})
		await command('kv', 'get', 'token', ...mount, ...scope, '--out', 'record.json')
		expect(JSON.parse(await readFile(join(cwd, 'record.json'), 'utf8'))).toEqual({ token: secret })
		await writeFile(join(cwd, 'scopes.json'), JSON.stringify([{ owner, namespace: 'chat' }]))
		await command(
			'export-sealed',
			...mount,
			'--scopes',
			'scopes.json',
			'--recipient',
			publicKey,
			'--out',
			'release.age',
		)
		const inspected = await command(
			'inspect',
			'--file',
			'release.age',
			'--identity-file',
			'identity.agekey',
		)
		expect(inspected.stdout).not.toContain(secret)
		expect(JSON.parse(inspected.stdout)).toEqual([
			{ owner, namespace: 'chat', key: 'token', kind: 'kv', revision: 1 },
		])
		await command('kv', 'delete', 'token', ...mount, ...scope)
		const compaction = await command('compact', ...mount)
		expect(JSON.parse(compaction.stdout)).toEqual({
			removedTombstones: 1,
		})
	} finally {
		await rm(cwd, { recursive: true, force: true })
	}
}, 30_000)
