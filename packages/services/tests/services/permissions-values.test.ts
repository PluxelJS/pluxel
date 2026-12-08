import {
	formatPluginDefinitionReference,
	parsePluginDefinitionAddress,
	type PluginDefinitionAddress,
} from '@pluxel/core'
import { describe, expect, it } from 'vitest'
import {
	allOf,
	createContext,
	definePerm,
	formatScopeId,
	parseScopeId,
	permContext,
	type ScopeDef,
} from '../../src/permissions'
import { ScopeRegistry, type ScopeRegistration, type ScopeValue } from '../../src/permissions/scope'

const reportsDef = parsePluginDefinitionAddress({
	entry: { kind: 'package-root', packageName: '@fixture/reports' },
	exportName: 'ReportsPlugin',
})
const discordDef = parsePluginDefinitionAddress({
	entry: { kind: 'package-root', packageName: '@fixture/discord' },
	exportName: 'DiscordPlugin',
})
const slackDef = parsePluginDefinitionAddress({
	entry: { kind: 'package-root', packageName: '@fixture/slack' },
	exportName: 'SlackPlugin',
})

function hostScopes() {
	const registry = new ScopeRegistry()
	const byId = new Map<string, ScopeRegistration>()
	return {
		registry,
		register<T extends ScopeValue, K extends string = string>(declaration: ScopeDef<T, K>) {
			const scope = registry.reserve(declaration)
			registry.commit(scope)
			byId.set(scope.scopeId, scope)
			return scope.key
		},
		catalog: () => registry.snapshot(byId),
	}
}

describe('permission values', () => {
	it('formats and parses canonical scope ids bijectively', () => {
		const rootId = formatScopeId(undefined, 'tenant.id')
		expect(rootId).toBe('tenant.id')
		expect(parseScopeId(rootId)).toEqual({ key: 'tenant.id' })
		expect('definition' in parseScopeId(rootId)).toBe(false)

		const pluginId = formatScopeId(discordDef, 'channel')
		expect(pluginId).toBe(`${formatPluginDefinitionReference(discordDef)}#channel`)
		expect(parseScopeId(pluginId)).toEqual({ definition: discordDef, key: 'channel' })

		const sourceDef = parsePluginDefinitionAddress({
			entry: { kind: 'source-entry', sourceSpace: 'workspace', path: 'src/discord.ts' },
			exportName: 'DiscordPlugin',
		})
		const sourceId = formatScopeId(sourceDef, 'guild.channel')
		expect(parseScopeId(sourceId)).toEqual({ definition: sourceDef, key: 'guild.channel' })

		for (const badKey of ['', 'bad:key', 'bad#key', 'bad..key', 'BadKey', '\ud800']) {
			expect(() => formatScopeId(undefined, badKey)).toThrow(TypeError)
			expect(() => formatScopeId(discordDef, badKey)).toThrow(TypeError)
		}
		for (const badId of [
			'',
			'bad:no-hash',
			`${formatPluginDefinitionReference(discordDef)}#`,
			`${formatPluginDefinitionReference(discordDef)}#bad#key`,
			`${formatPluginDefinitionReference(discordDef)}#fork=east#channel`,
			'not-a-ref#channel',
		]) {
			expect(() => parseScopeId(badId)).toThrow(TypeError)
		}
	})

	it('validates owner-bound action, scope, pattern, and plugin declarations with lazy resolution', () => {
		let loweredAddress: PluginDefinitionAddress | undefined
		const lazyOwner = {
			address() {
				if (!loweredAddress) throw new Error('Plugin not lowered yet')
				return loweredAddress
			},
		}

		const translate = (locale?: string) => locale ?? 'Export'
		const table = {
			'report.export-details': {
				defaultEffect: 'deny',
				label: translate,
				description: 'Export report details',
			},
		} as const
		const declaration = definePerm.plugin(lazyOwner, {
			actions: table,
			scopes: { project: { type: String } },
		})
		const exported = declaration.actions['report.export-details']
		expect(Object.isFrozen(declaration)).toBe(true)
		expect(Object.isFrozen(declaration.actions)).toBe(true)
		expect(Object.isFrozen(exported)).toBe(true)
		expect(exported.action).toBe('report.export-details')
		expect(exported.defaultEffect).toBe('deny')
		expect(exported.label).toBe(translate)
		expect(exported.description).toBe('Export report details')

		// Owner is not resolved until .definition / .scopeId is accessed.
		const lazyScope = declaration.scopes.project
		const lazyPattern = declaration.pattern('report.*')
		expect(() => exported.definition).toThrow('Plugin not lowered yet')
		expect(() => lazyScope.scopeId).toThrow('Plugin not lowered yet')

		loweredAddress = reportsDef
		expect(exported).not.toBe(table['report.export-details'])
		expect(exported.definition).toEqual(reportsDef)
		expect(lazyScope.definition).toEqual(reportsDef)
		expect(lazyScope.scopeId).toBe(formatScopeId(reportsDef, 'project'))
		expect(lazyPattern.definition).toEqual(reportsDef)
		expect(lazyPattern.pattern).toBe('report.*')

		expect(() => definePerm.plugin(null as never, { actions: table })).toThrow(TypeError)
		expect(() => definePerm.plugin({} as never, { actions: table })).toThrow(TypeError)
		expect(() =>
			definePerm.plugin(reportsDef, {
				actions: {
					'report.export-details': {
						...table['report.export-details'],
						action: 'report.override',
					} as never,
				},
			}),
		).toThrow(/Unexpected.*action/)
		expect(() =>
			definePerm.plugin(reportsDef, {
				actions: { 'report..export': table['report.export-details'] },
			}),
		).toThrow(/Invalid/)
		expect(() =>
			definePerm.plugin(reportsDef, {
				actions: {
					'report.export-details': { ...table['report.export-details'], description: '' },
				},
			}),
		).toThrow(/description/)
		expect(() =>
			definePerm.plugin(reportsDef, {
				actions: { 'report.export-details': { ...table['report.export-details'], label: '' } },
			}),
		).toThrow(/label/)
		expect(() =>
			definePerm.plugin(reportsDef, {
				actions: {
					'report.export-details': { ...table['report.export-details'], defaultEffect: undefined! },
				},
			}),
		).toThrow(/effect/i)
		expect(() => declaration.pattern('report..*')).toThrow(/Invalid/)
		expect(() => declaration.pattern('report.*.read')).toThrow(/Invalid/)

		const tenant = definePerm.rootScope('tenant', String, {
			label: 'Tenant',
			description: 'Global tenant',
		})
		expect(tenant.definition).toBeUndefined()
		expect(tenant.scopeId).toBe('tenant')

		const guildLabel = (locale?: string) => (locale === 'zh-CN' ? '服务器' : 'Guild')
		const discordPerms = definePerm.plugin(discordDef, {
			scopes: {
				guild: {
					type: BigInt,
					label: guildLabel,
					description: 'Target Discord guild',
				},
				channel: { type: BigInt },
			},
			actions: {
				'mod.kick': {
					defaultEffect: 'deny',
					description: 'Kick member',
					scopes: ['guild', 'channel', 'guild', tenant],
				},
			},
		})
		expect(discordPerms.scopes.guild.scopeId).toBe(formatScopeId(discordDef, 'guild'))
		expect(discordPerms.scopes.channel.scopeId).toBe(formatScopeId(discordDef, 'channel'))
		expect(discordPerms.actions['mod.kick'].scopes).toEqual([
			discordPerms.scopes.guild,
			discordPerms.scopes.channel,
			tenant,
		])
		expect(Object.isFrozen(discordPerms.actions['mod.kick'].scopes)).toBe(true)
		expect(discordPerms.all.pattern).toBe('*')
		expect(discordPerms.all.definition).toEqual(discordDef)
		expect(discordPerms.pattern('mod.*').pattern).toBe('mod.*')

		expect(() =>
			definePerm.plugin(discordDef, {
				scopes: { channel: { type: BigInt } },
				actions: {
					'mod.bad': {
						defaultEffect: 'deny',
						description: 'Bad',
						scopes: ['unknown' as never],
					},
				},
			}),
		).toThrow(/Unknown local scope/)

		expect(() =>
			definePerm.plugin(discordDef, {
				actions: {
					'mod.bad': {
						defaultEffect: 'deny',
						description: 'Bad',
						scopes: [{ key: 'forged', type: String } as never],
					},
				},
			}),
		).toThrow(/definePerm\.plugin/)
		expect(() => definePerm.rootScope('bad.label', String, { label: '' })).toThrow(/label/)
		expect(() => definePerm.rootScope('bad.desc', String, { description: '' })).toThrow(
			/description/,
		)
		expect(() => definePerm.rootScope('bad.extra', String, { extra: true } as never)).toThrow(
			/Unexpected/,
		)
		expect(() => definePerm.rootScope('bad:colon', String)).toThrow(TypeError)
		expect(() =>
			definePerm.plugin(discordDef, { scopes: { 'bad#hash': { type: String } } }),
		).toThrow(TypeError)
		expect(() =>
			definePerm.plugin(discordDef, {
				scopes: { channel: { key: 'other', type: BigInt } as never },
			}),
		).toThrow(/Unexpected.*key/)

		const numeric = definePerm.plugin(discordDef, {
			scopes: { 1: { type: Number } },
			actions: { 1: { description: 'Run action', defaultEffect: 'deny', scopes: ['1'] } },
		})
		const numericKey: '1' = numeric.scopes[1].key
		const numericAction: '1' = numeric.actions[1].action
		expect([numericKey, numericAction]).toEqual(['1', '1'])
		expect(numeric.actions[1].scopes).toEqual([numeric.scopes[1]])
	})

	it('encodes canonical subjects with a typed value after the first colon', () => {
		const discord = definePerm.subject('discord', BigInt)
		const id = 340282366920938463463374607431768211455n
		expect(discord.key(id)).toBe(`discord:${String(id)}`)
		expect(discord.parse(discord.key(id))).toBe(id)
		expect(discord.parse('discord:-42')).toBe(-42n)
		for (const input of ['other:42', 'discord:042', 'discord:-0', 'discord:42:12', 'discord:']) {
			expect(discord.parse(input)).toBeUndefined()
		}
		const job = definePerm.subject('job', String)
		expect(job.parse(job.key('nightly:東京'))).toBe('nightly:東京')
		expect(() => job.key('job\0name')).toThrow(TypeError)
		expect(() => definePerm.subject('invalid:prefix', String)).toThrow(TypeError)
		expect(() => definePerm.rootScope('\ud800', String)).toThrow(TypeError)
		const integer = definePerm.subject('integer', Number)
		expect(integer.key(-0)).toBe('integer:0')
		for (const value of [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]) {
			expect(integer.parse(integer.key(value))).toBe(value)
		}
		expect(integer.parse('integer:9007199254740992')).toBeUndefined()
		expect(() => integer.key(3.5)).toThrow(TypeError)
	})

	it('appends native and static dimensions without changing the original context', () => {
		const local = hostScopes()
		const foreign = hostScopes()
		const {
			scopes: { guild: guildDef, channel: channelDef },
		} = definePerm.plugin(discordDef, {
			scopes: {
				guild: { type: BigInt },
				channel: { type: Number },
			},
		})
		const localGuild = local.register(guildDef)
		const foreignGuild = foreign.register(guildDef)
		const projectDef = definePerm.plugin(reportsDef, {
			scopes: { project: { type: String } },
		}).scopes.project
		const project = local.register(projectDef)
		const channel = local.register(channelDef)
		const device = local.register(definePerm.rootScope('discord.device', String))
		const page = local.register(definePerm.rootScope('report.page', Number))
		const origin = createContext('discord:42')
		const context = origin.with([localGuild, 90071992547409921n], [channel, -0]).with(project, 'A')
		expect(context.subjectKey).toBe('discord:42')
		expect(context.with(channel, 0)).toBe(context)
		expect(context.with(channelDef, 0)).toBe(context)
		expect(context.get(channel)).toBe(0)
		expect(context.get(channelDef)).toBe(0)
		expect(context.get(localGuild)).toBe(90071992547409921n)
		expect(context.get(guildDef)).toBe(90071992547409921n)
		expect(context.toScopes()).toEqual([
			{ definition: discordDef, key: 'channel', value: '0' },
			{ definition: discordDef, key: 'guild', value: '90071992547409921' },
			{ definition: reportsDef, key: 'project', value: 'A' },
		])

		// Context built purely with static ScopeDef (via .of() and tuple) works offline and resolves lazily.
		const slackChannelDef = definePerm.plugin(slackDef, {
			scopes: { channel: { type: String } },
		}).scopes.channel
		const staticCtx = createContext('discord:42', {
			scopes: [channelDef.of(5), slackChannelDef.of('C123')],
		})
		expect(staticCtx.get(channelDef)).toBe(5)
		expect(staticCtx.get(channel)).toBe(5)
		expect(staticCtx.get(slackChannelDef)).toBe('C123')
		expect(staticCtx.toScopes()).toEqual([
			{ definition: discordDef, key: 'channel', value: '5' },
			{ definition: slackDef, key: 'channel', value: 'C123' },
		])
		// Catalog resolves committed static scopes and omits unregistered ones (fail-closed).
		const catalog = local.catalog()
		const resolved = catalog.contextValues(staticCtx)
		expect(resolved.get(catalog.scope(channelDef.scopeId)!.ordinal)).toBe(5)
		expect(resolved.size).toBe(1)
		expect(catalog.contextValues(staticCtx)).toBe(resolved)

		// Promoting a static scope to a registered key with same value succeeds; conflicting value throws.
		expect(staticCtx.with(channel, 5).get(channel)).toBe(5)
		expect(() => staticCtx.with(channel, 6)).toThrow(/Conflicting value/)
		expect(() => context.with(channelDef, 1)).toThrow(/Conflicting value/)

		const extended = context.with([device, 'mobile'], [page, 2])
		expect(extended.get(project)).toBe('A')
		expect(extended.get(device)).toBe('mobile')
		expect(extended.get(page)).toBe(2)
		expect(context.get(device)).toBeUndefined()
		expect(context.get(page)).toBeUndefined()
		expect(Object.isFrozen(context)).toBe(true)
		expect(Object.isFrozen(context.toScopes()[0])).toBe(true)
		expect(origin.with(foreignGuild, 9n).get(foreignGuild)).toBe(9n)
		expect(origin.toScopes()).toEqual([])
		expect(() => context.with(channel, 1)).toThrow(/Conflicting value/)
		expect(() => context.with(foreignGuild, 9n)).toThrow(TypeError)
		expect(() => context.get(foreignGuild)).toThrow(TypeError)
		expect(() => foreign.registry.contextStatus(context)).toThrow(TypeError)
		expect(() =>
			createContext('discord:42', {
				scopes: [
					[localGuild, 1n],
					[localGuild, 2n],
				],
			}),
		).toThrow(TypeError)
		expect(() => context.get({ ...project })).toThrow(TypeError)
		expect(Object.isFrozen(permContext.of(context))).toBe(true)
		expect(() => permContext.of({ ...context })).toThrow(TypeError)
		expect(() => createContext('before\0after')).toThrow(TypeError)
		expect(() =>
			createContext('discord:42', Object.defineProperty({}, 'subject', { value: 'other' })),
		).toThrow(/Unexpected permission context option: subject/)
		const extra = { scopes: [] as const, [Symbol('identity')]: 'other' }
		expect(() => createContext('discord:42', extra)).toThrow(/Unexpected permission context option/)
		const forgedSignal = Object.defineProperty(Object.create(AbortSignal.prototype), 'aborted', {
			value: false,
		})
		expect(() => createContext('discord:42', { signal: forgedSignal })).toThrow(TypeError)
		expect(() => context.withSignal(forgedSignal)).toThrow(TypeError)
	})

	it('keeps the first cancellation reason while sharing unchanged dimensions', () => {
		const local = hostScopes()
		const key = local.register(definePerm.rootScope('project', String))
		const incoming = new AbortController()
		const deadline = new AbortController()
		const reason = { source: 'deadline' }
		const context = createContext('discord:42', { scopes: [[key, 'A']], signal: incoming.signal })
		const merged = context.withSignal(deadline.signal)
		expect(merged.get(key)).toBe('A')
		expect(merged.withSignal(merged.signal!)).toBe(merged)
		deadline.abort(reason)
		incoming.abort('upstream')
		expect(merged.signal?.reason).toBe(reason)
		expect(context.signal?.reason).toBe('upstream')
		expect(createContext('discord:42', { signal: incoming.signal }).signal?.reason).toBe('upstream')
	})

	it('expires only abandoned candidate keys and keeps published keys stable', () => {
		const registry = new ScopeRegistry()
		const declaration = definePerm.rootScope('project', String)
		const candidate = registry.reserve(declaration)
		const peer = registry.reserve(declaration)
		expect(peer.key).toBe(candidate.key)
		const context = createContext('discord:42', { scopes: [[candidate.key, 'A']] })
		expect(registry.contextStatus(context)).toBe('pending')
		const before = registry.snapshot(new Map())
		const after = registry.snapshot(new Map([[candidate.scopeId, candidate]]))
		registry.release(candidate)
		expect(registry.contextStatus(context)).toBe('pending')
		registry.commit(peer)
		expect(registry.contextStatus(context)).toBe('ready')
		expect(before.scope('project')).toBeUndefined()
		expect(after.scope('project')?.codec.name).toBe('stringId')
		registry.release(peer)
		expect(registry.reserve(declaration).key).toBe(candidate.key)
		const pending = registry.reserve(definePerm.rootScope('waiting', BigInt))
		const lost = registry.reserve(definePerm.rootScope('lost', String))
		const invalid = context.with([pending.key, 1n], [lost.key, 'B'])
		registry.release(lost)
		const replacement = registry.reserve(definePerm.rootScope('lost', String))
		expect(replacement.key).not.toBe(lost.key)
		expect(() => registry.contextStatus(invalid)).toThrow(/Revoked/)
		expect(() => invalid.toScopes()).toThrow(/Revoked/)
		expect(() => createContext('discord:42').with(lost.key, 'B')).toThrow(/Revoked/)
	})

	it('round-trips canonical management selectors and context DTOs for both root and plugin scopes', () => {
		const local = hostScopes()
		const foreign = hostScopes()
		const channelLabel = () => {
			throw new Error('label must stay cold')
		}
		const discordChannel = definePerm.plugin(discordDef, {
			scopes: {
				channel: {
					type: BigInt,
					label: channelLabel,
					description: 'Discord channel ID',
				},
			},
		}).scopes.channel
		const slackChannel = definePerm.plugin(slackDef, {
			scopes: { channel: { type: String } },
		}).scopes.channel
		const unregisteredScope = definePerm.plugin(reportsDef, {
			scopes: { missing: { type: String } },
		}).scopes.missing
		const tenant = definePerm.rootScope('tenant', String)

		const localDiscordChannel = local.register(discordChannel)
		const foreignDiscordChannel = foreign.register(discordChannel)
		const localSlackChannel = local.register(slackChannel)
		const localTenant = local.register(tenant)
		const scopes = local.catalog()

		expect(scopes.list()).toEqual([
			{
				scopeId: discordChannel.scopeId,
				definition: discordDef,
				key: 'channel',
				codec: 'bigintId',
				label: channelLabel,
				description: 'Discord channel ID',
			},
			{
				scopeId: slackChannel.scopeId,
				definition: slackDef,
				key: 'channel',
				codec: 'stringId',
			},
			{
				scopeId: 'tenant',
				key: 'tenant',
				codec: 'stringId',
			},
		])
		expect(scopes.scope(discordChannel.scopeId)?.label).toBe(channelLabel)
		expect(scopes.scope({ definition: discordDef, key: 'channel' })?.description).toBe(
			'Discord channel ID',
		)
		expect(scopes.scope('tenant')?.codec.name).toBe('stringId')
		expect('label' in scopes.scope('tenant')!).toBe(false)
		expect(scopes.scope(discordChannel.scopeId)!.ordinal).not.toBe(
			scopes.scope(slackChannel.scopeId)!.ordinal,
		)

		// Offline static selectors work identically to registered selectors and serialize cleanly.
		const selector = allOf(
			localTenant.eq('acme'),
			discordChannel.oneOf([10n, 7n, 10n]),
			slackChannel.eq('C99'),
		)
		const dto = [
			{ definition: discordDef, key: 'channel', values: ['10', '7'] },
			{ definition: slackDef, key: 'channel', values: ['C99'] },
			{ key: 'tenant', values: ['acme'] },
		]
		expect(scopes.serialize(selector)).toEqual(dto)
		expect(scopes.serialize(scopes.selectorFromDto(dto))).toEqual(dto)

		// Duplicate detection across registered and static forms for the same scopeId.
		expect(() => allOf(localDiscordChannel.eq(7n), discordChannel.eq(8n))).toThrow(
			/Duplicate scope key/,
		)
		expect(() => allOf(selector, localTenant.eq('acme'))).toThrow(/Duplicate scope key/)
		expect(() => allOf(localTenant.eq('acme'), foreignDiscordChannel.eq(7n))).toThrow(TypeError)
		expect(() => scopes.serialize(foreignDiscordChannel.eq(7n))).toThrow(TypeError)
		expect(() => scopes.serialize(unregisteredScope.eq('nope'))).toThrow(/Unknown permission scope/)
		expect(() => discordChannel.eq('bad' as never)).toThrow(TypeError)
		expect(() => discordChannel.oneOf([])).toThrow(TypeError)

		expect(() =>
			scopes.selectorFromDto([{ definition: discordDef, key: 'channel', values: ['07'] }]),
		).toThrow(TypeError)
		expect(() =>
			scopes.selectorFromDto([
				{ definition: discordDef, key: 'channel', values: ['7'] },
				{ definition: discordDef, key: 'channel', values: ['8'] },
			]),
		).toThrow(/Duplicate scope key/)
		expect(() =>
			scopes.selectorFromDto([
				{ definition: discordDef, key: 'channel', values: Array(129).fill('7') },
			]),
		).toThrow(TypeError)

		const wire = [
			{ definition: discordDef, key: 'channel', value: '7' },
			{ definition: slackDef, key: 'channel', value: 'C99' },
			{ key: 'tenant', value: 'acme' },
		]
		const context = scopes.contextFromDto('discord:42', wire)
		expect(context.get(localDiscordChannel)).toBe(7n)
		expect(context.get(localSlackChannel)).toBe('C99')
		expect(context.get(localTenant)).toBe('acme')
		expect(context.toScopes()).toEqual(wire)
		expect(scopes.contextValues(context).get(scopes.scope(discordChannel.scopeId)!.ordinal)).toBe(
			7n,
		)
		expect(scopes.contextValues(context).get(scopes.scope(slackChannel.scopeId)!.ordinal)).toBe(
			'C99',
		)
		expect(() => scopes.contextFromDto('discord:42', [wire[0]!, wire[0]!])).toThrow(/Duplicate/)

		// Plain non-canonical definition copies resolve identically and still trigger duplicate checks.
		const plainDiscordDef = {
			entry: { kind: 'package-root' as const, packageName: '@fixture/discord' },
			exportName: 'DiscordPlugin',
		}
		const fromPlain = scopes.contextFromDto('discord:42', [
			{ definition: plainDiscordDef, key: 'channel', value: '7' },
			{ key: 'tenant', value: 'acme' },
		])
		expect(fromPlain.get(localDiscordChannel)).toBe(7n)
		expect(fromPlain.get(localTenant)).toBe('acme')
		expect(() =>
			scopes.contextFromDto('discord:42', [
				{ definition: discordDef, key: 'channel', value: '7' },
				{ definition: plainDiscordDef, key: 'channel', value: '8' },
			]),
		).toThrow(/Duplicate/)
	})

	it('promotes inline and overflow deferred static scopes and refreshes across catalogs', () => {
		const host = hostScopes()
		const tenantDef = definePerm.rootScope('tenant', String)
		const channelDef = definePerm.plugin(discordDef, {
			scopes: { channel: { type: BigInt } },
		}).scopes.channel
		const roomDef = definePerm.plugin(slackDef, {
			scopes: { room: { type: String } },
		}).scopes.room
		const projectDef = definePerm.plugin(reportsDef, {
			scopes: { project: { type: Number } },
		}).scopes.project

		const tenantKey = host.register(tenantDef)
		const channelKey = host.register(channelDef)
		const roomKey = host.register(roomDef)
		const initialCatalog = host.catalog()

		// 4 deferred scopes exercise #deferredFirst, #deferredSecond, and #deferredRest.
		const ctx = createContext('discord:42', {
			scopes: [tenantDef.of('acme'), channelDef.of(7n), roomDef.of('R1'), projectDef.of(9)],
		})
		expect(ctx.get(tenantDef)).toBe('acme')
		expect(ctx.get(channelDef)).toBe(7n)
		expect(ctx.get(roomDef)).toBe('R1')
		expect(ctx.get(projectDef)).toBe(9)
		expect(ctx.get(tenantKey)).toBe('acme')
		expect(ctx.get(channelKey)).toBe(7n)
		expect(ctx.get(roomKey)).toBe('R1')

		// Promote first, second, and overflow deferred scopes independently and verify none are dropped.
		const promoteFirst = ctx.with(tenantKey, 'acme')
		expect(promoteFirst.toScopes()).toEqual(ctx.toScopes())
		expect(promoteFirst.get(channelDef)).toBe(7n)
		expect(promoteFirst.get(roomDef)).toBe('R1')
		expect(promoteFirst.get(projectDef)).toBe(9)

		const promoteSecond = ctx.with(channelKey, 7n)
		expect(promoteSecond.toScopes()).toEqual(ctx.toScopes())
		expect(promoteSecond.get(tenantDef)).toBe('acme')
		expect(promoteSecond.get(roomDef)).toBe('R1')
		expect(promoteSecond.get(projectDef)).toBe(9)

		const promoteRest = ctx.with(roomKey, 'R1')
		expect(promoteRest.toScopes()).toEqual(ctx.toScopes())
		expect(promoteRest.get(tenantDef)).toBe('acme')
		expect(promoteRest.get(channelDef)).toBe(7n)
		expect(promoteRest.get(projectDef)).toBe(9)

		// Resolve against initial catalog (project offline), then against updated catalog (project online).
		const before = initialCatalog.contextValues(ctx)
		expect(before.size).toBe(3)
		expect(initialCatalog.contextValues(ctx)).toBe(before)

		host.register(projectDef)
		const nextCatalog = host.catalog()
		const after = nextCatalog.contextValues(ctx)
		expect(after.size).toBe(4)
		expect(after.get(nextCatalog.scope(projectDef.scopeId)!.ordinal)).toBe(9)
		expect(nextCatalog.contextValues(ctx)).toBe(after)
	})
})
