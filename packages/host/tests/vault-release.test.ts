import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Miniflare } from 'miniflare'
import { expect, it } from 'vitest'
import { buildSealedVaultReleaseBundle } from './support/vault-release-bundle'

it('reads the same single-file Vault application in Node and workerd', async () => {
	const { chunks, pair, wrong, value, input, expected } = await buildSealedVaultReleaseBundle()
	expect(chunks).toHaveLength(1)
	const chunk = chunks[0]!
	expect([...chunk.imports, ...chunk.dynamicImports].filter((id) => id !== chunk.fileName)).toEqual(
		[],
	)
	expect(chunk.fileName).toBe('app.mjs')
	const artifacts = chunk.code + JSON.stringify(chunk.map)
	expect(artifacts).not.toContain(pair.privateKey)
	expect(artifacts).not.toContain(value)

	const release = await mkdtemp(join(tmpdir(), 'pluxel-vault-release-'))
	try {
		await mkdir(join(release, 'empty'))
		await writeFile(join(release, 'empty', 'app.mjs'), chunk.code)
		for (const [env, result] of [
			[input, expected],
			[{}, { error: 'missing_identity' }],
			[{ PLUXEL_VAULT_DEPLOY_IDENTITY: wrong.privateKey }, { error: 'decrypt_failed' }],
		] as const) {
			const node = await promisify(execFile)(
				process.execPath,
				[
					'--input-type=module',
					'-e',
					"const {read} = await import('./app.mjs'); console.log(JSON.stringify(await read({PLUXEL_VAULT_DEPLOY_IDENTITY:process.env.PLUXEL_VAULT_DEPLOY_IDENTITY})))",
				],
				{ cwd: join(release, 'empty'), env },
			)
			expect(JSON.parse(node.stdout.trim())).toEqual(result)
		}
	} finally {
		await rm(release, { recursive: true, force: true })
	}

	const worker = new Miniflare({
		host: '127.0.0.1',
		port: 0,
		workers: [
			{
				config: {
					name: 'sealed-vault',
					compatibilityDate: '2026-11-03',
					compatibilityFlags: ['no_nodejs_compat', 'no_nodejs_compat_v2'],
					manifest: {
						mainModule: 'app.mjs',
						modules: { 'app.mjs': { type: 'esm', contents: chunk.code } },
					},
					env: { PLUXEL_VAULT_DEPLOY_IDENTITY: { type: 'text', value: pair.privateKey } },
				},
			},
		],
	})
	try {
		const r = await worker.dispatchFetch('https://vault.test/')
		expect(r.status).toBe(200)
		expect(await r.json()).toEqual(expected)
	} finally {
		await worker.dispose()
	}
}, 60_000)
