import {
	formatPluginDefinitionReference,
	parsePluginDefinitionAddress,
	type PluginDefinitionAddress,
} from '@pluxel/core'
import { TaggedError } from '@pluxel/core/better-result'
import { describe, expect, it } from 'vitest'
import {
	allOfScopes,
	createPermContext,
	definePluginPermissions,
	defineRootPermissionScope,
	definePermissionSubject,
	ForbiddenError,
	formatPermissionScopeId,
	parsePermissionScopeId,
	permContext,
	type Perm,
} from '../../src/permissions'
import { scopeIdentity } from '../../src/permissions/definition'
import { CommittedScopeCatalog } from '../../src/permissions/scope'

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

describe('permission values', () => {
	it('formats and parses canonical scope ids bijectively', () => {
		const rootId = formatPermissionScopeId(undefined, 'tenant.id')
		expect(rootId).toBe('tenant.id')
		expect(parsePermissionScopeId(rootId)).toEqual({ key: 'tenant.id' })
		expect('definition' in parsePermissionScopeId(rootId)).toBe(false)

		const pluginId = formatPermissionScopeId(discordDef, 'channel')
		expect(pluginId).toBe(`${formatPluginDefinitionReference(discordDef)}#channel`)
		expect(parsePermissionScopeId(pluginId)).toEqual({ definition: discordDef, key: 'channel' })

		const sourceDef = parsePluginDefinitionAddress({
			entry: { kind: 'source-entry', sourceSpace: 'workspace', path: 'src/discord.ts' },
			exportName: 'DiscordPlugin',
		})
		const sourceId = formatPermissionScopeId(sourceDef, 'guild.channel')
		expect(parsePermissionScopeId(sourceId)).toEqual({
			definition: sourceDef,
			key: 'guild.channel',
		})

		for (const badKey of ['', 'bad:key', 'bad#key', 'bad..key', 'BadKey', '\ud800']) {
			expect(() => formatPermissionScopeId(undefined, badKey)).toThrow(TypeError)
			expect(() => formatPermissionScopeId(discordDef, badKey)).toThrow(TypeError)
		}
		for (const badId of [
			'',
			'bad:no-hash',
			`${formatPluginDefinitionReference(discordDef)}#`,
			`${formatPluginDefinitionReference(discordDef)}#bad#key`,
			`${formatPluginDefinitionReference(discordDef)}#fork=east#channel`,
			'not-a-ref#channel',
		]) {
			expect(() => parsePermissionScopeId(badId)).toThrow(TypeError)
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
		const declaration = definePluginPermissions(lazyOwner, {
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
		expect(lazyScope.scopeId).toBe(formatPermissionScopeId(reportsDef, 'project'))
		expect(lazyPattern.definition).toEqual(reportsDef)
		expect(lazyPattern.pattern).toBe('report.*')

		expect(() => definePluginPermissions(null as never, { actions: table })).toThrow(TypeError)
		expect(() => definePluginPermissions({} as never, { actions: table })).toThrow(TypeError)
		expect(() =>
			definePluginPermissions(reportsDef, {
				actions: {
					'report.export-details': {
						...table['report.export-details'],
						action: 'report.override',
					} as never,
				},
			}),
		).toThrow(/Unexpected.*action/)
		expect(() =>
			definePluginPermissions(reportsDef, {
				actions: { 'report..export': table['report.export-details'] },
			}),
		).toThrow(/Invalid/)
		expect(() =>
			definePluginPermissions(reportsDef, {
				actions: {
					'report.export-details': { ...table['report.export-details'], description: '' },
				},
			}),
		).toThrow(/description/)
		expect(() =>
			definePluginPermissions(reportsDef, {
				actions: { 'report.export-details': { ...table['report.export-details'], label: '' } },
			}),
		).toThrow(/label/)
		expect(() =>
			definePluginPermissions(reportsDef, {
				actions: {
					'report.export-details': { ...table['report.export-details'], defaultEffect: undefined! },
				},
			}),
		).toThrow(/effect/i)
		expect(() => declaration.pattern('report..*')).toThrow(/Invalid/)
		expect(() => declaration.pattern('report.*.read')).toThrow(/Invalid/)

		const tenant = defineRootPermissionScope('tenant', String, {
			label: 'Tenant',
			description: 'Global tenant',
		})
		expect(tenant.definition).toBeUndefined()
		expect(tenant.scopeId).toBe('tenant')

		const guildLabel = (locale?: string) => (locale === 'zh-CN' ? '服务器' : 'Guild')
		const discordPerms = definePluginPermissions(discordDef, {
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
		expect(discordPerms.scopes.guild.scopeId).toBe(formatPermissionScopeId(discordDef, 'guild'))
		expect(discordPerms.scopes.channel.scopeId).toBe(formatPermissionScopeId(discordDef, 'channel'))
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
			definePluginPermissions(discordDef, {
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
			definePluginPermissions(discordDef, {
				actions: {
					'mod.bad': {
						defaultEffect: 'deny',
						description: 'Bad',
						scopes: [{ key: 'forged', type: String } as never],
					},
				},
			}),
		).toThrow(/definePluginPermissions/)
		expect(() => defineRootPermissionScope('bad.label', String, { label: '' })).toThrow(/label/)
		expect(() => defineRootPermissionScope('bad.desc', String, { description: '' })).toThrow(
			/description/,
		)
		expect(() => defineRootPermissionScope('bad.extra', String, { extra: true } as never)).toThrow(
			/Unexpected/,
		)
		expect(() => defineRootPermissionScope('bad:colon', String)).toThrow(TypeError)
		expect(() =>
			definePluginPermissions(discordDef, { scopes: { 'bad#hash': { type: String } } }),
		).toThrow(TypeError)
		expect(() =>
			definePluginPermissions(discordDef, {
				scopes: { channel: { key: 'other', type: BigInt } as never },
			}),
		).toThrow(/Unexpected.*key/)

		const numeric = definePluginPermissions(discordDef, {
			scopes: { 1: { type: Number } },
			actions: { 1: { description: 'Run action', defaultEffect: 'deny', scopes: ['1'] } },
		})
		const numericKey: '1' = numeric.scopes[1].key
		const numericAction: '1' = numeric.actions[1].action
		expect([numericKey, numericAction]).toEqual(['1', '1'])
		expect(numeric.actions[1].scopes).toEqual([numeric.scopes[1]])
	})

	it('encodes canonical subjects with a typed value after the first colon', () => {
		const discord = definePermissionSubject('discord', BigInt)
		const id = 340282366920938463463374607431768211455n
		expect(discord.key(id)).toBe(`discord:${String(id)}`)
		expect(discord.parse(discord.key(id))).toBe(id)
		expect(discord.parse('discord:-42')).toBe(-42n)
		for (const input of ['other:42', 'discord:042', 'discord:-0', 'discord:42:12', 'discord:']) {
			expect(discord.parse(input)).toBeUndefined()
		}
		const job = definePermissionSubject('job', String)
		expect(job.parse(job.key('nightly:東京'))).toBe('nightly:東京')
		expect(() => job.key('job\0name')).toThrow(TypeError)
		expect(() => definePermissionSubject('invalid:prefix', String)).toThrow(TypeError)
		expect(() => defineRootPermissionScope('\ud800', String)).toThrow(TypeError)
		const integer = definePermissionSubject('integer', Number)
		expect(integer.key(-0)).toBe('integer:0')
		for (const value of [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]) {
			expect(integer.parse(integer.key(value))).toBe(value)
		}
		expect(integer.parse('integer:9007199254740992')).toBeUndefined()
		expect(() => integer.key(3.5)).toThrow(TypeError)
	})

	it('normalizes scope entries and keeps context data independent from a Host', () => {
		const { guild, channel } = definePluginPermissions(discordDef, {
			scopes: { guild: { type: BigInt }, channel: { type: Number } },
		}).scopes
		const project = definePluginPermissions(reportsDef, {
			scopes: { project: { type: String } },
		}).scopes.project
		const otherProject = definePluginPermissions(reportsDef, {
			scopes: { project: { type: String } },
		}).scopes.project
		const incompatible = definePluginPermissions(discordDef, {
			scopes: { channel: { type: String } },
		}).scopes.channel

		const original = createPermContext('discord:42')
		const guildEntry = guild.of(90071992547409921n)
		const context = original.with(guildEntry, channel.of(-0)).with(project, 'A')
		expect(context.with(channel, 0)).toBe(context)
		expect(context.with(otherProject.of('A'))).toBe(context)
		expect(context.get(otherProject)).toBe('A')
		expect(context.get(channel)).toBe(0)
		expect(context.get(guild)).toBe(90071992547409921n)
		expect(context.toScopes()).toEqual([
			{ definition: discordDef, key: 'channel', value: '0' },
			{ definition: discordDef, key: 'guild', value: '90071992547409921' },
			{ definition: reportsDef, key: 'project', value: 'A' },
		])
		expect(original.toScopes()).toEqual([])
		expect(Object.isFrozen(guildEntry)).toBe(true)
		expect(Object.isFrozen(context)).toBe(true)
		expect(Object.isFrozen(context.toScopes()[0])).toBe(true)

		const left = scopeCatalog(channel, guild)
		const right = scopeCatalog(guild, channel, project)
		const leftValues = left.contextValues(context)
		const rightValues = right.contextValues(context)
		expect(leftValues.size).toBe(2)
		expect(rightValues.size).toBe(3)
		expect(leftValues.get(0)).toBe(0)
		expect(rightValues.get(0)).toBe(90071992547409921n)
		expect(rightValues.get(2)).toBe('A')
		expect(left.contextValues(context)).toBe(leftValues)
		expect(right.contextValues(context)).toBe(rightValues)
		expect(scopeCatalog(project).contextValues(context).size).toBe(1)
		expect(() => scopeCatalog(incompatible).contextValues(context)).toThrow(/Conflicting codec/)
		expect(() => context.get(incompatible)).toThrow(/Conflicting codec/)
		expect(() => context.with(incompatible, '0')).toThrow(/Conflicting value/)
		expect(() => context.with(otherProject, 'B')).toThrow(/Conflicting value/)
		expect(() => createPermContext('discord:42', { scopes: [guild.of(1n), guild.of(2n)] })).toThrow(
			/Conflicting value/,
		)
	})

	it('rejects forged entries, tuples, contexts and invalid values or options', () => {
		const guild = defineRootPermissionScope('guild', BigInt)
		const context = createPermContext('discord:42')
		expect(() => guild.of('7' as never)).toThrow(/bigint/)
		expect(() => context.with(guild, '7' as never)).toThrow(/bigint/)
		expect(() => context.with([guild, 7n] as never)).toThrow(/scope\.of/)
		expect(() => context.with({ ...guild.of(7n) })).toThrow(/scope\.of/)
		expect(() => createPermContext('discord:42', { scopes: [[guild, 7n] as never] })).toThrow(
			/scope\.of/,
		)
		expect(() => context.get({ ...guild })).toThrow(TypeError)
		expect(Object.isFrozen(permContext.of(context))).toBe(true)
		expect(() => permContext.of({ ...context })).toThrow(TypeError)
		expect(() => createPermContext('before\0after')).toThrow(TypeError)
		const extra = { scopes: [] as const, [Symbol('identity')]: 'other' }
		expect(() => createPermContext('discord:42', extra)).toThrow(
			/Unexpected permission context option/,
		)
		const forgedSignal = Object.defineProperty(Object.create(AbortSignal.prototype), 'aborted', {
			value: false,
		})
		expect(() => createPermContext('discord:42', { signal: forgedSignal })).toThrow(TypeError)
		expect(() => context.withSignal(forgedSignal)).toThrow(TypeError)
	})

	it('keeps the first cancellation reason and reuses resolved scope values', () => {
		const project = defineRootPermissionScope('project', String)
		const catalog = scopeCatalog(project)
		const incoming = new AbortController()
		const deadline = new AbortController()
		const reason = { source: 'deadline' }
		const context = createPermContext('discord:42', {
			scopes: [project.of('A')],
			signal: incoming.signal,
		})
		const merged = context.withSignal(deadline.signal)
		expect(merged.get(project)).toBe('A')
		expect(catalog.contextValues(merged)).toBe(catalog.contextValues(context))
		expect(merged.withSignal(merged.signal!)).toBe(merged)
		deadline.abort(reason)
		incoming.abort('upstream')
		expect(merged.signal?.reason).toBe(reason)
		expect(context.signal?.reason).toBe('upstream')
		expect(createPermContext('discord:42', { signal: incoming.signal }).signal?.reason).toBe(
			'upstream',
		)
	})

	it('round-trips canonical management selectors and context DTOs across different catalogs', () => {
		const channelLabel = () => {
			throw new Error('label must stay cold')
		}
		const discordChannel = definePluginPermissions(discordDef, {
			scopes: { channel: { type: BigInt, label: channelLabel, description: 'Discord channel ID' } },
		}).scopes.channel
		const slackChannel = definePluginPermissions(slackDef, {
			scopes: { channel: { type: String } },
		}).scopes.channel
		const tenant = defineRootPermissionScope('tenant', String)
		const scopes = scopeCatalog(discordChannel, slackChannel, tenant)
		const otherCatalog = scopeCatalog(tenant, discordChannel, slackChannel)

		expect(scopes.list()).toEqual([
			{
				scopeId: discordChannel.scopeId,
				definition: discordDef,
				key: 'channel',
				codec: 'bigintId',
				label: channelLabel,
				description: 'Discord channel ID',
			},
			{ scopeId: slackChannel.scopeId, definition: slackDef, key: 'channel', codec: 'stringId' },
			{ scopeId: 'tenant', key: 'tenant', codec: 'stringId' },
		])
		expect(scopes.scope({ definition: discordDef, key: 'channel' })?.description).toBe(
			'Discord channel ID',
		)
		expect(scopes.scope('tenant')?.codec.name).toBe('stringId')
		expect('label' in scopes.scope('tenant')!).toBe(false)
		expect(scopes.scope(discordChannel.scopeId)!.ordinal).not.toBe(
			scopes.scope(slackChannel.scopeId)!.ordinal,
		)

		const selector = allOfScopes(
			tenant.eq('acme'),
			discordChannel.oneOf([10n, 7n, 10n]),
			slackChannel.eq('C99'),
		)
		const dto = [
			{ definition: discordDef, key: 'channel', values: ['10', '7'] },
			{ definition: slackDef, key: 'channel', values: ['C99'] },
			{ key: 'tenant', values: ['acme'] },
		]
		expect(scopes.serialize(selector)).toEqual(dto)
		expect(otherCatalog.serialize(scopes.selectorFromDto(dto))).toEqual(dto)
		expect(() => allOfScopes(selector, tenant.eq('acme'))).toThrow(/Duplicate scope key/)
		expect(() => scopeCatalog(tenant).serialize(selector)).toThrow(/Unknown permission scope/)
		expect(() => discordChannel.oneOf([])).toThrow(TypeError)
		expect(() =>
			scopes.selectorFromDto([{ definition: discordDef, key: 'channel', values: ['07'] }]),
		).toThrow(TypeError)
		expect(() => scopes.selectorFromDto([dto[0]!, dto[0]!])).toThrow(/Duplicate scope key/)
		expect(() =>
			scopes.selectorFromDto([{ key: 'tenant', values: Array(129).fill('acme') }]),
		).toThrow(TypeError)

		const wire = [
			{ definition: discordDef, key: 'channel', value: '7' },
			{ definition: slackDef, key: 'channel', value: 'C99' },
			{ key: 'tenant', value: 'acme' },
		]
		const context = scopes.contextFromDto('discord:42', wire)
		expect(context.get(discordChannel)).toBe(7n)
		expect(context.get(slackChannel)).toBe('C99')
		expect(context.get(tenant)).toBe('acme')
		expect(context.toScopes()).toEqual(wire)
		expect(otherCatalog.contextValues(context).get(1)).toBe(7n)
		expect(otherCatalog.contextValues(context).get(2)).toBe('C99')
		expect(scopes.resource(discordChannel.of(7n))).toEqual(wire[0])
		expect(() => scopes.contextFromDto('discord:42', [wire[0]!, wire[0]!])).toThrow(/Duplicate/)

		const copiedResource = { ...wire[0]!, definition: { ...discordDef } }
		expect(scopes.contextFromDto('discord:42', [copiedResource]).get(discordChannel)).toBe(7n)
		expect(() => scopes.contextFromDto('discord:42', [wire[0]!, copiedResource])).toThrow(
			/Duplicate/,
		)
	})

	it('refreshes ordinal lookups when an additional scope commits', () => {
		const dimensions = Array.from({ length: 12 }, (_, index) =>
			defineRootPermissionScope(`zone.${index}`, Number),
		)
		const moving = dimensions.at(-1)!
		const context = createPermContext('discord:42', {
			scopes: dimensions.map((scope, index) => scope.of(index)),
		})
		const before = scopeCatalog(...dimensions.slice(0, -1))
		const after = scopeCatalog(...dimensions)
		expect(before.contextValues(context).size).toBe(11)
		expect(before.contextValues(context).get(11)).toBeUndefined()
		expect(after.contextValues(context).size).toBe(12)
		expect(after.contextValues(context).get(11)).toBe(11)
		expect(context.with(moving, 11)).toBe(context)
	})

	it('recognizes a tagged permission denial with an undefined retryable field', () => {
		class Denied extends TaggedError('ForbiddenError')<{
			message: string
			retryable: boolean | undefined
		}> {}
		expect(ForbiddenError.is(new Denied({ message: 'Denied', retryable: undefined }))).toBe(true)
	})

	it('reuses contexts cleanly across catalogs with different scope ordinals and handles high-arity scopes', () => {
		const alpha = defineRootPermissionScope('multi.alpha', String)
		const beta = defineRootPermissionScope('multi.beta', Number)
		const extraScopes = Array.from({ length: 9 }, (_, i) =>
			defineRootPermissionScope(`multi.extra_${i}`, Number),
		)

		const catalogA = scopeCatalog(alpha, beta, ...extraScopes)
		const catalogB = scopeCatalog(beta, alpha)
		const alphaA = catalogA.scope(alpha.scopeId)!.ordinal
		const betaA = catalogA.scope(beta.scopeId)!.ordinal
		const alphaB = catalogB.scope(alpha.scopeId)!.ordinal
		const betaB = catalogB.scope(beta.scopeId)!.ordinal
		expect(alphaA).not.toBe(alphaB)
		expect(betaA).not.toBe(betaB)

		// ScopeEntry tokens expose no own properties and reject forged objects.
		const entry = alpha.of('a1')
		expect(Reflect.ownKeys(entry)).toEqual([])
		expect(() => createPermContext('user:1', { scopes: [{} as never] })).toThrow(TypeError)

		// Same context (and DTO-derived context pre-cached for catalog A) resolves correctly on both catalogs.
		const nativeCtx = createPermContext('user:1', { scopes: [beta.of(7), alpha.of('a1')] })
		expect(nativeCtx.toScopes()).toEqual([
			{ key: 'multi.alpha', value: 'a1' },
			{ key: 'multi.beta', value: '7' },
		])
		expect(nativeCtx.with(alpha, 'a1')).toBe(nativeCtx)
		expect(() => nativeCtx.with(alpha, 'a2')).toThrow(/Conflicting value/)

		const dtoCtx = catalogA.contextFromDto('user:1', nativeCtx.toScopes())
		for (const ctx of [nativeCtx, dtoCtx]) {
			const valsA1 = catalogA.contextValues(ctx)
			expect(valsA1.get(alphaA)).toBe('a1')
			expect(valsA1.get(betaA)).toBe(7)
			expect(catalogA.contextValues(ctx)).toBe(valsA1)

			const valsB = catalogB.contextValues(ctx)
			expect(valsB.get(alphaB)).toBe('a1')
			expect(valsB.get(betaB)).toBe(7)

			const valsA2 = catalogA.contextValues(ctx)
			expect(valsA2.get(alphaA)).toBe('a1')
			expect(valsA2.get(betaA)).toBe(7)
		}

		// High-arity (>8) scopes exercise Map dedup in ScopeValues and #byOrdinal lookup in OrdinalScopeValues.
		const wideCtx = nativeCtx.with(...extraScopes.map((scope, i) => scope.of(i + 10)))
		const wideVals = catalogA.contextValues(wideCtx)
		expect(wideVals.size).toBe(11)
		expect(wideVals.get(alphaA)).toBe('a1')
		expect(wideVals.get(betaA)).toBe(7)
		for (let i = 0; i < extraScopes.length; i++) {
			const ordinal = catalogA.scope(extraScopes[i]!.scopeId)!.ordinal
			expect(wideVals.get(ordinal)).toBe(i + 10)
		}
		expect(wideCtx.toScopes().map((item) => item.key)).toEqual(
			[alpha.scopeId, beta.scopeId, ...extraScopes.map((s) => s.scopeId)].sort(),
		)
	})
})

function scopeCatalog(...scopes: readonly Perm.Scope<any>[]) {
	return new CommittedScopeCatalog(
		new Map(
			scopes.map((scope, ordinal) => [
				scope.scopeId,
				{
					scope: scopeIdentity(scope),
					ordinal,
					label: scope.label,
					description: scope.description,
				},
			]),
		),
	)
}
