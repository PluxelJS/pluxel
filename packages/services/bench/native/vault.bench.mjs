import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { BasePlugin, Plugin } from '@pluxel/core'
import { requirePluginService, requireVaultHost } from '@pluxel/core/internal'
import { PLUGIN_LOWERING_ABI_VERSION, __setPluginDefinition } from '@pluxel/core/toolchain'
import { sealVault } from '@pluxel/core/vault'
import { plugin, createHost } from '@pluxel/host'

// oxlint-disable-next-line pluxel/plugin-base-class-requires-plugin-registration -- Plain Node runs the benchmark against installed exports. The plugin is explicitly registered below.
class Credentials extends BasePlugin {}
Plugin()(Credentials)
__setPluginDefinition(Credentials, {
	abiVersion: PLUGIN_LOWERING_ABI_VERSION,
	kind: 'plugin',
	definition: {
		entry: { kind: 'package-root', packageName: 'vault-bench' },
		exportName: 'Credentials',
	},
})
const owner = Credentials.nodeAddress()

// Each measurement starts in a fresh process. Sealing and its allocations belong to the publisher.
if (process.argv[2] === '--measure') {
	const { count, blobBytes, base64, deployIdentity } = JSON.parse(await text(process.stdin))
	const start = performance.now()
	const ciphertext = Uint8Array.fromBase64(base64)
	const host = await createHost({
		document: false,
		plugins: [plugin(Credentials, { autoStart: true })],
		coreConfig: { vault: { backend: 'sealed', ciphertext, deployIdentity } },
	})
	try {
		await host.start()
		const ready = performance.now()
		const kv = requirePluginService(host.ctx).getInstance(owner).ctx.vault.kv()
		const open = performance.now()
		const first = await kv.get('key-0')
		assert.equal(first.value, 'fixture-0')
		const loaded = performance.now()
		const samples = []
		for (let i = 0; i < 1000; i++) {
			const index = (i * 37) % count
			const before = performance.now()
			const result = await kv.get('key-' + index)
			samples.push((performance.now() - before) * 1000)
			assert.equal(result.value, 'fixture-' + index)
		}
		samples.sort((a, b) => a - b)
		console.log(
			JSON.stringify({
				node: process.version,
				count,
				blobBytes,
				ciphertextBytes: ciphertext.length,
				inlineBase64Bytes: base64.length,
				readyMs: ready - start,
				firstGetMs: loaded - open,
				peakRssMiB: process.resourceUsage().maxRSS / 1024,
				getP50Us: samples[499],
				getP95Us: samples[949],
			}),
		)
	} finally {
		await host.close()
	}
} else {
	const host = await createHost({ plugins: [], document: false })
	try {
		const { publicKey, privateKey } = await requireVaultHost(host.ctx).admin.generateDeployKey()
		for (const count of [1_000, 10_000]) {
			for (const blobBytes of [0, 65_536]) {
				const records = Array.from({ length: count }, (_, i) => ({
					owner,
					key: 'key-' + i,
					kind: 'kv',
					revision: 1,
					value: 'fixture-' + i,
				}))
				if (blobBytes)
					records.push({
						owner,
						key: 'certificate',
						kind: 'blob',
						bytes: new Uint8Array(blobBytes),
					})
				const sealed = await sealVault(records, [publicKey])
				const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--measure'], {
					stdio: ['pipe', 'inherit', 'inherit'],
				})
				const exited = once(child, 'exit')
				child.stdin.end(
					JSON.stringify({
						count,
						blobBytes,
						base64: Buffer.from(sealed).toString('base64'),
						deployIdentity: privateKey,
					}),
				)
				const [code] = await exited
				assert.equal(code, 0)
			}
		}
	} finally {
		await host.close()
	}
}
