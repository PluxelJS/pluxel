import {
	BasePlugin,
	Plugin,
	formatPluginNodeReference,
	secret,
	type ConfigControl,
	type PluginInit,
} from '@pluxel/core'
import { requirePluginService, requireVaultHost } from '@pluxel/core/internal'
import { VaultError } from '@pluxel/core/vault'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as v from 'valibot'
import { expect, it } from 'vitest'
import { createHost, fromEnv, fromFile, inlineSecret, plugin } from '../../src/index'
import { createEmbeddedHost } from '../../src/embedded'
import { createDocumentStorage } from '../support/document-storage'

const Credential = v.object({ user: v.string(), password: v.string() })
const Config = v.object({
	label: v.optional(v.string()),
	limit: v.optional(v.number(), 1),
	bots: v.optional(
		v.record(
			v.string(),
			v.object({
				enabled: v.optional(v.boolean(), true),
				token: v.optional(secret(v.pipe(v.string(), v.minLength(2)))),
			}),
		),
		{},
	),
	credential: v.optional(secret(Credential)),
})
@Plugin()
class Configured extends BasePlugin {
	static readonly forkable = true
	declare static readonly $spec: typeof Config
	readonly settings = this.$use.config(Config)
	private settingsControl!: ConfigControl<typeof Config>
	ownConfig() {
		return this.settingsControl.get()
	}
	protected init(init: PluginInit) {
		this.settingsControl = init.configControl(this.settings)
		init.onConfigUpdate(this.settings, () => undefined)
	}
}

it.each(['json', 'binary'] as const)(
	'rejects newline trimming for %s files at declaration',
	(format) => {
		expect(() => fromFile('input', { format, trimTrailingNewline: false } as never)).toThrow(
			expect.objectContaining({ code: 'invalid_binding' }),
		)
	},
)

it('requires a defined portable value when declaring an in-memory credential', () => {
	expect(() => inlineSecret(undefined as never)).toThrow(
		expect.objectContaining({ code: 'invalid_binding' }),
	)
	expect(() => inlineSecret({ tokens: [fromEnv('TOKEN')] } as never)).toThrow(/symbol key/)
	expect(inlineSecret(null).value).toBeNull()
	expect(inlineSecret('').value).toBe('')
})

it('merges layers and derives env/JSON/text transports while isolating credential values', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-config-inputs-'))
	try {
		const path = join(root, 'config.json')
		const token = join(root, 'token')
		await writeFile(
			path,
			JSON.stringify({
				label: 'file',
				limit: 2,
				bots: {
					'ops/~eu': { token: 'file-value', enabled: false },
					backup: { token: 'backup-value' },
				},
			}),
		)
		await writeFile(token, 'mounted-secret\r\n')
		const owner = Configured.nodeAddress()
		const sharedLayers = [
			fromFile(path),
			{
				limit: fromEnv('LIMIT'),
				label: fromEnv('LABEL', { optional: true }),
				bots: { 'ops/~eu': { token: fromFile(token) } },
				credential: inlineSecret({ user: 'user', password: 'private-password' }),
			},
		] as const
		await using host = await createHost({
			document: 'session',
			env: { LIMIT: '3' },
			plugins: [
				plugin(Configured, {
					autoStart: true,
					config: sharedLayers,
					vault: { session: inlineSecret('private-vault') },
				}),
				plugin(Configured.fork('explicit'), { config: sharedLayers }),
				Configured.fork('independent'),
			],
		})
		await host.start()
		const view = await host.config.get(owner)
		expect(view).toMatchObject({
			ok: true,
			config: { label: 'file', limit: 3, bots: { 'ops/~eu': { enabled: false } } },
			secrets: [
				{ path: ['bots', 'ops/~eu', 'token'], source: 'file', name: token, readonly: true },
				{ path: ['bots', 'backup', 'token'], source: 'file', name: path, readonly: true },
				{ path: ['credential'], source: 'code', readonly: true },
			],
		})
		expect(JSON.stringify(view)).not.toMatch(
			/mounted-secret|backup-value|private-password|file-value/,
		)
		const instance = requirePluginService(host.ctx).getInstance(Configured)!
		expect(instance.settings.bots['ops/~eu']?.token).toBe('mounted-secret')
		expect(await instance.ctx.vault.kv().keys()).toEqual(['session'])
		expect(() => instance.ctx.vault.kv({ namespace: '$config' })).toThrow(VaultError)
		expect(() => instance.ctx.vault.blobs({ namespace: '$other' })).toThrow(VaultError)
		const own = await instance.ownConfig()
		expect(own).toMatchObject({
			ok: true,
			config: { credential: { password: 'private-password' } },
		})
		await expect(host.config.get(Configured.fork('explicit'))).resolves.toMatchObject({
			secrets: view.ok ? view.secrets : [],
		})
		await expect(host.config.get(Configured.fork('independent'))).resolves.toMatchObject({
			secrets: [],
		})
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

it('rejects literal credentials, embedded file inputs and missing required env without leaking values', async () => {
	await expect(
		createHost({
			plugins: [
				plugin(Configured, { config: { bots: { ops: { token: 'literal-value' as never } } } }),
			],
		}),
	).rejects.toMatchObject({ code: 'literal_secret_in_config', path: ['bots', 'ops', 'token'] })
	await expect(
		createEmbeddedHost({
			plugins: [plugin(Configured, { config: fromFile('config.json') }) as never],
		}),
	).rejects.toMatchObject({ code: 'invalid_binding' })
	await expect(
		createHost({
			plugins: [plugin(Configured, { config: { bots: { ops: { token: fromEnv('MISSING') } } } })],
		}),
	).rejects.toMatchObject({ code: 'missing_input' })
})

it('stores and clears credentials in Vault without writing YAML for a secret-only change', async () => {
	const document = createDocumentStorage()
	const owner = Configured.nodeAddress()
	await using host = await createHost({
		coreConfig: { vault: { backend: 'encrypted' } },
		document: { storage: () => document },
		plugins: [
			plugin(Configured, {
				autoStart: true,
				configMode: 'saved-first',
				config: { credential: inlineSecret({ user: 'declared', password: 'declared-value' }) },
			}),
		],
	})
	await host.start()
	const initial = await host.config.get(owner)
	const saved = await host.config.patch(owner, {
		set: { credential: { user: 'saved', password: 'saved-value' } },
	})
	expect(saved).toMatchObject({
		ok: true,
		application: 'applied',
		managedInput: null,
		effectiveInput: {},
		secrets: [{ path: ['credential'], source: 'saved', readonly: false }],
	})
	expect(await document.getText('pluxel.yaml')).toBeUndefined()
	expect(saved.ok && initial.ok && saved.managedRevision).not.toBe(
		initial.ok && initial.managedRevision,
	)
	expect(await requireVaultHost(host.ctx).config(owner).saved.keys()).toEqual(['/credential'])
	const instance = requirePluginService(host.ctx).getInstance(Configured)!
	expect(instance.settings.credential?.password).toBe('saved-value')
	await expect(
		host.config.patch(owner, { remove: [['credential', 'password']] }),
	).resolves.toMatchObject({ ok: false, code: 'invalid_input' })
	await expect(host.config.patch(owner, { remove: [['credential']] })).resolves.toMatchObject({
		ok: true,
		secrets: [{ source: 'code' }],
	})
	expect(instance.settings.credential?.password).toBe('declared-value')
	expect(await requireVaultHost(host.ctx).config(owner).saved.keys()).toEqual([])
})

it('confirms YAML before removing credentials and rolls back preliminary writes on a failed flush', async () => {
	const document = createDocumentStorage()
	let fail = false
	const owner = Configured.nodeAddress()
	await using host = await createHost({
		coreConfig: { vault: { backend: 'encrypted' } },
		document: {
			storage: () => ({
				getText: document.getText.bind(document),
				stat: document.stat.bind(document),
				async put(key, value) {
					if (fail) throw new Error('storage unavailable')
					await document.put(key, value)
				},
			}),
		},
		plugins: [plugin(Configured, { autoStart: true })],
	})
	await host.start()
	await expect(
		host.config.patch(owner, { set: { bots: { 'ops/~eu': { token: 'existing-token' } } } }),
	).resolves.toMatchObject({ ok: true })
	const saved = requireVaultHost(host.ctx).config(owner).saved
	expect(await saved.keys()).toEqual(['/bots/ops~1~0eu/token'])
	expect(await document.getText('pluxel.yaml')).not.toContain('existing-token')
	fail = true
	await expect(
		host.config.patch(owner, {
			set: { bots: { next: { token: 'next-token' } } },
			remove: [['bots', 'ops/~eu']],
		}),
	).resolves.toMatchObject({ ok: false, code: 'persistence_failed' })
	expect(await saved.keys()).toEqual(['/bots/ops~1~0eu/token'])
	fail = false
	await expect(host.config.patch(owner, { remove: [['bots', 'ops/~eu']] })).resolves.toMatchObject({
		ok: true,
	})
	expect(await saved.keys()).toEqual([])
})

it('rejects YAML credentials and keeps fork credentials scoped and cleared on removal', async () => {
	const document = createDocumentStorage()
	const owner = Configured.fork('east').nodeAddress()
	await using host = await createHost({
		document: { storage: () => document },
		coreConfig: { vault: { backend: 'encrypted' } },
		plugins: [plugin(Configured)],
	})
	await host.start()
	await expect(
		host.forks.ensure(owner, { config: { bots: { a: { token: 'fork-secret' } } } }),
	).resolves.toMatchObject({ ok: true })
	expect(await requireVaultHost(host.ctx).config(owner).saved.keys()).toEqual(['/bots/a/token'])
	expect(await requireVaultHost(host.ctx).config(Configured.nodeAddress()).saved.keys()).toEqual([])
	await expect(host.forks.remove(owner)).resolves.toMatchObject({ ok: true })
	expect(await requireVaultHost(host.ctx).config(owner).saved.keys()).toEqual([])
	await document.put(
		'pluxel.yaml',
		[
			'version: 1',
			'pluginNodes:',
			`  ${JSON.stringify(formatPluginNodeReference(Configured.nodeAddress()))}:`,
			'    config: { credential: { user: no, password: plaintext } }',
		].join('\n'),
	)

	await expect(host.deployment.reload()).rejects.toMatchObject({
		code: 'secret_in_plaintext_config',
	})
})

it('reads more than 100 saved secret config entries without truncation', async () => {
	const document = createDocumentStorage()
	const owner = Configured.nodeAddress()
	const bots: Record<string, { token: string }> = {}
	for (let index = 0; index < 105; index++) {
		bots[`bot-${String(index).padStart(3, '0')}`] = { token: `secret-token-${index}` }
	}
	await using host = await createHost({
		document: { storage: () => document },
		coreConfig: { vault: { backend: 'encrypted' } },
		plugins: [plugin(Configured, { autoStart: true })],
	})
	await host.start()
	await expect(host.config.patch(owner, { set: { bots } })).resolves.toMatchObject({
		ok: true,
		application: 'applied',
	})
	const saved = await host.config.get(owner)
	expect(saved.ok).toBe(true)
	expect(saved.ok ? saved.secrets : []).toHaveLength(105)
	const instance = requirePluginService(host.ctx).getInstance(Configured)!
	expect(Object.keys(instance.settings.bots ?? {})).toHaveLength(105)
	expect(instance.settings.bots?.['bot-104']?.token).toBe('secret-token-104')

	// Reload from persisted YAML + Vault to verify readConfigSecrets paginates past 100 keys.
	await host.deployment.reload()
	const reloaded = requirePluginService(host.ctx).getInstance(Configured)!
	expect(Object.keys(reloaded.settings.bots ?? {})).toHaveLength(105)
	expect(reloaded.settings.bots?.['bot-104']?.token).toBe('secret-token-104')
})
