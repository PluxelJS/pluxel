import { describe, expect, it } from 'vitest'
import * as v from 'valibot'
import { BasePlugin, PLUXEL_SPEC, Plugin, type PluginDefinitionAddress } from '@pluxel/core'
import { requireVaultHost } from '@pluxel/core/internal'
import { createCoreInternalTestHost } from '@pluxel/core/internal/test'
import { __setPluginDefinition, PLUGIN_LOWERING_ABI_VERSION } from '@pluxel/core/toolchain'
import { VaultError, inspectVaultRelease, sealVault } from '@pluxel/core/vault'

let seq = 0
function defAddr(exportName: string): PluginDefinitionAddress {
	return {
		entry: {
			kind: 'source-entry',
			sourceSpace: 'app',
			path: `tests/vault-refinements-${++seq}.ts`,
		},
		exportName,
	}
}

function createVaultOwner() {
	class VaultOwner extends BasePlugin {
		static readonly [PLUXEL_SPEC] = { forkable: true } as const
	}
	Plugin()(VaultOwner)
	__setPluginDefinition(VaultOwner, {
		abiVersion: PLUGIN_LOWERING_ABI_VERSION,
		kind: 'plugin',
		definition: defAddr('VaultOwner'),
		forkable: true,
	})
	return VaultOwner
}

const VaultOwner = createVaultOwner()

describe('Vault platform API refinements', () => {
	it('disposes watch and watchPrefix subscriptions via TC39 Symbol.dispose (using)', async () => {
		await using host = createCoreInternalTestHost({ vault: { backend: 'encrypted' } })
		const owner = await host.start(VaultOwner)
		const kv = owner.ctx.vault.kv()
		const keyEvents: unknown[] = []
		const prefixEvents: unknown[] = []

		{
			using sub = await kv.watch('api:key', (snap) => {
				keyEvents.push(snap.value)
			})
			using prefixSub = await kv.watchPrefix('api:', (snap) => {
				prefixEvents.push(snap.value)
			})
			expect(sub.snapshot.exists).toBe(false)
			expect(prefixSub.snapshots).toEqual([])
			await kv.set('api:key', 'first')
			expect(keyEvents).toEqual(['first'])
			expect(prefixEvents).toEqual(['first'])
		}

		// Both subscriptions were disposed when leaving the `using` block.
		await kv.set('api:key', 'second')
		expect(keyEvents).toEqual(['first'])
		expect(prefixEvents).toEqual(['first'])
	})

	it('returns a frozen array from blobs.list()', async () => {
		await using host = createCoreInternalTestHost({ vault: { backend: 'encrypted' } })
		const owner = await host.start(VaultOwner)
		const blobs = owner.ctx.vault.blobs()
		await blobs.open('alpha').writeText('a')
		await blobs.open('beta').writeText('b')

		const names = await blobs.list()
		expect(names).toEqual(['alpha', 'beta'])
		expect(Object.isFrozen(names)).toBe(true)
	})

	it('supports VaultKvTransaction.read() schema validation inside kv.batch()', async () => {
		await using host = createCoreInternalTestHost({ vault: { backend: 'encrypted' } })
		const owner = await host.start(VaultOwner)
		const kv = owner.ctx.vault.kv()
		const TokenSchema = v.object({ token: v.string(), ttl: v.number() })

		await kv.set('valid', { token: 'abc', ttl: 60 })
		await kv.set('invalid', { token: 123 })

		const result = await kv.batch(async (tx) => {
			const missing = await tx.read('missing', TokenSchema)
			const valid = await tx.read('valid', TokenSchema)
			return { missing, valid }
		})

		expect(result.missing).toMatchObject({ exists: false, value: undefined })
		expect(result.valid).toMatchObject({ exists: true, value: { token: 'abc', ttl: 60 } })

		await expect(kv.batch(async (tx) => tx.read('invalid', TokenSchema))).rejects.toBeInstanceOf(
			VaultError,
		)
	})

	it('exposes VaultAdmin.generateDeployKey, accepts PluginNodeTarget in VaultScopeInput, and honors AbortSignal on sealVault/inspectVaultRelease', async () => {
		await using host = createCoreInternalTestHost({ vault: { backend: 'encrypted' } })
		const east = VaultOwner.fork('east')
		const eastNode = host.fork(VaultOwner, 'east')
		host.add(VaultOwner)
		await host.commit()

		const vaultHost = requireVaultHost(host.ctx)
		const { admin } = vaultHost

		// generateDeployKey works and rejects pre-aborted signal.
		const abortedReason = new Error('deploy-key-cancelled')
		await expect(
			admin.generateDeployKey({ signal: AbortSignal.abort(abortedReason) }),
		).rejects.toBe(abortedReason)
		const pair = await admin.generateDeployKey()
		expect(pair.publicKey).toMatch(/^age1/)
		expect(pair.privateKey).toMatch(/^AGE-SECRET-KEY-/)

		// VaultScopeInput accepts concrete class and .fork() targets directly across provision, metadata, exportSealed.
		await admin.provision({ owner: VaultOwner, kind: 'kv', action: 'set', key: 'k1', value: 'v1' })
		await admin.provision({ owner: east, kind: 'kv', action: 'set', key: 'k2', value: 'v2' })

		const defaultMeta = await admin.metadata({ owner: VaultOwner, kv: true })
		expect(defaultMeta.kv?.map((item) => item.key)).toEqual(['k1'])
		const eastMeta = await admin.metadata({ owner: east, kv: true })
		expect(eastMeta.kv?.map((item) => item.key)).toEqual(['k2'])

		expect(await host.require(eastNode).ctx.vault.kv().get('k2')).toMatchObject({
			exists: true,
			value: 'v2',
		})

		const exported = await admin.exportSealed(
			[{ owner: VaultOwner }, { owner: east }],
			[pair.publicKey],
		)
		const inspected = await inspectVaultRelease(exported, pair.privateKey)
		expect(inspected).toHaveLength(2)

		// sealVault and inspectVaultRelease accept PluginNodeTarget & AbortSignal.
		const sealAbort = new Error('seal-cancelled')
		await expect(
			sealVault(
				[{ owner: east, kind: 'kv', key: 'secret', revision: 1, value: 'ok' }],
				[pair.publicKey],
				{ signal: AbortSignal.abort(sealAbort) },
			),
		).rejects.toBe(sealAbort)

		const sealed = await sealVault(
			[
				{ owner: VaultOwner, kind: 'kv', key: 'a', revision: 1, value: 1 },
				{ owner: east, kind: 'kv', key: 'b', revision: 1, value: 2 },
			],
			[pair.publicKey],
		)
		const inspectAbort = new Error('inspect-cancelled')
		await expect(
			inspectVaultRelease(sealed, pair.privateKey, { signal: AbortSignal.abort(inspectAbort) }),
		).rejects.toBe(inspectAbort)

		const releaseMeta = await inspectVaultRelease(sealed, pair.privateKey)
		expect(releaseMeta.map((row) => ({ key: row.key, variant: row.owner.variant }))).toEqual([
			{ key: 'a', variant: 'default' },
			{ key: 'b', variant: 'fork' },
		])
	})
})
