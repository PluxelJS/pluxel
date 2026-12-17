import {
	formatPluginNodeReference,
	BasePlugin,
	PLUXEL_SPEC,
	Plugin,
	parsePluginNodeAddress,
} from '@pluxel/core'
import { requireConfigService } from '@pluxel/core/internal'
import { expect, it, vi } from 'vitest'
import { plugin, createHost } from '../../src/index'
import { mergeRecord, snapshotHostConfig } from '../../src/config-records'
import { canonicalHostPolicyInput, snapshotHostPolicy } from '../../src/policy-input'
import { createDocumentStorage } from '../support/document-storage'

@Plugin()
class Tenant extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
}

it.each([
	['pluxel.yaml', '{'],
	['pluxel.yaml', JSON.stringify({ version: 3, plugins: [] })],
	['pluxel.yaml', JSON.stringify({ version: 1, pluginNodes: [] })],
	['pluxel.yaml', JSON.stringify({ version: 7 })],
	['pluxel.yaml', JSON.stringify({ version: 1, policy: { startTimeoutMs: 2_147_483_648 } })],
	['pluxel.yaml', JSON.stringify({ version: 1, policy: { stopConcurrency: 0 } })],
	['pluxel.yaml', JSON.stringify({ version: 1, policy: { unsupported: true } })],
])('refuses malformed %s at startup and leaves the file intact (%s)', async (key, text) => {
	const disk = createDocumentStorage()
	await disk.put(key, text)
	const document = { storage: () => disk }
	await expect(createHost({ plugins: [], document: document })).rejects.toThrow(key)
	expect(await disk.getText(key)).toBe(text)
})

it('refuses saved startup intent referring to a fork excluded by the selected deployment mode', async () => {
	const fork = Tenant.fork('east').nodeAddress()
	const disk = createDocumentStorage()
	await disk.put(
		'pluxel.yaml',
		JSON.stringify({
			version: 1,
			pluginNodes: { [formatPluginNodeReference(fork)]: { autoStart: true, deploy: true } },
		}),
	)
	await expect(
		createHost({
			plugins: [plugin(Tenant)],
			document: { storage: () => disk },
			policy: { modes: { forks: 'declared-only' } },
		}),
	).rejects.toThrow('absent from policy.forks')
})

it('validates authored declarations as portable input without reading accessors', () => {
	const owner = parsePluginNodeAddress(Tenant.nodeAddress())
	const read = vi.fn(() => ({ node: owner, autoStart: true }))
	const accessor = Object.defineProperty([], '0', { enumerable: true, get: read })
	expect(() => canonicalHostPolicyInput({ autoStart: accessor })).toThrow(
		/enumerable data properties|accessors/,
	)
	expect(() => snapshotHostConfig({}, accessor)).toThrow(/data elements/)
	expect(read).not.toHaveBeenCalled()
	expect(() =>
		canonicalHostPolicyInput({
			autoStart: [
				{ node: owner, autoStart: true },
				{ node: owner, autoStart: false },
			],
		}),
	).toThrow(/duplicates/)
	expect(() =>
		canonicalHostPolicyInput({ forks: [{ node: owner, deploy: true }] } as never),
	).toThrow(/fork/)
	for (const policy of [
		{ mode: 'typo' },
		{ modes: { typo: 'saved-first' } },
		{ startConcurrency: 0 },
	]) {
		expect(() => snapshotHostPolicy(policy as never)).toThrow(/policy|startConcurrency/)
	}
	for (const value of [Array(1), () => 1]) {
		expect(() => snapshotHostConfig({}, [{ owner, config: { value } }])).toThrow(
			/portable|dense|config|Unsupported/i,
		)
	}
})

it('stores identity-only policy addresses and rejects copied implementation evidence', () => {
	const fork = Tenant.fork('east')
	expect(canonicalHostPolicyInput({ forks: [{ node: fork, deploy: true }] }).forks).toEqual([
		{ node: fork.nodeAddress(), deploy: true },
	])
	expect(() =>
		canonicalHostPolicyInput({ forks: [{ node: { ...fork } as never, deploy: true }] }),
	).toThrow('copied or detached')
})

it('reuses only the frozen choices admitted for the same policy field', () => {
	const choice = { node: Tenant.fork('east').nodeAddress(), deploy: true }
	const input = Object.freeze([choice])
	const { forks } = canonicalHostPolicyInput({ forks: input })
	choice.deploy = false
	expect(forks?.[0]?.deploy).toBe(true)
	expect(canonicalHostPolicyInput({ forks: input }).forks?.[0]?.deploy).toBe(false)
	expect(canonicalHostPolicyInput({ forks }).forks).toBe(forks)
	expect(() => canonicalHostPolicyInput({ autoStart: forks } as never)).toThrow(/deploy/)
})

it('preserves configuration mode entries and merges saved values without merging array items', () => {
	const owner = Tenant.nodeAddress()
	const mode = { owner, mode: 'saved-first' as const }
	expect(snapshotHostConfig({}, [mode]).records).toMatchObject([mode])
	expect(() => snapshotHostConfig({}, [mode, { owner, config: {} }])).toThrow('duplicates')
	expect(() => snapshotHostConfig({}, [{ owner }])).toThrow('requires mode or config')
	expect(
		mergeRecord(
			{
				fields: { keep: true, replace: 1 },
				rows: [{ id: 'previous', status: 'done' }],
				label: 'old',
			},
			{ fields: { replace: {} }, rows: [{ id: 'next' }], label: null },
		),
	).toEqual({ fields: { keep: true, replace: {} }, rows: [{ id: 'next' }], label: null })
})

it('requires Host transaction admission for direct configuration mutations', async () => {
	await using host = await createHost({ plugins: [plugin(Tenant)] })
	const config = requireConfigService(host.ctx)
	expect(() => config.patchConfig(Tenant.nodeAddress(), { injected: true })).toThrow('host.config')
})

it('rejects malformed application options before acquiring services', async () => {
	const prepares = vi.fn()
	const services = [{ name: 'probe', provides: [] as const, prepare: prepares }]
	await expect(createHost({ plugins: [], service: [], services } as never)).rejects.toThrow(
		'unsupported "service"',
	)
	await expect(
		Promise.resolve().then(() =>
			createHost({ plugins: [plugin(Tenant.nodeAddress() as never)], services } as never),
		),
	).rejects.toThrow('requires a Plugin constructor')
	expect(prepares).not.toHaveBeenCalled()
})
