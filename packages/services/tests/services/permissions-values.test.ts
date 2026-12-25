import {
	formatPluginDefinitionReference,
	parsePluginDefinitionAddress,
	BasePlugin,
	definePluginRef,
	Plugin,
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
	parsePermissionActionName,
	parsePermissionActionPattern,
	parsePermissionScopeId,
	permContext,
	type Perm,
} from '../../src/permissions'
import { scopeIdentity } from '../../src/permissions/definition'
import { CommittedScopeCatalog } from '../../src/permissions/scope'

const reportsRef = definePluginRef<Reports>()
const discordRef = definePluginRef<Discord>()
const slackRef = definePluginRef<Slack>()
const reportsDef = reportsRef.definitionAddress()
const discordDef = discordRef.definitionAddress()
const slackDef = slackRef.definitionAddress()

@Plugin()
class Reports extends BasePlugin {}
@Plugin()
class Discord extends BasePlugin {}
@Plugin()
class Slack extends BasePlugin {}

describe('permission values', () => {
	it('uses one exact grammar for declared actions and provider pattern inputs', () => {
		const declaration = definePluginPermissions(reportsRef, {})
		for (const name of ['report', 'report.export-details', 'jobs_1.run', '1']) {
			expect(parsePermissionActionName(name)).toBe(name)
			expect(parsePermissionActionPattern(name)).toBe(name)
			expect(declaration.pattern(name).pattern).toBe(name)
		}
		for (const pattern of ['*', 'report.*', 'report.export-details.*']) {
			expect(() => parsePermissionActionName(pattern)).toThrow(TypeError)
			expect(parsePermissionActionPattern(pattern)).toBe(pattern)
			expect(declaration.pattern(pattern).pattern).toBe(pattern)
		}
		for (const invalid of [
			null,
			1,
			'',
			'.read',
			'Report',
			' report',
			'read ',
			'a..b',
			'.*',
			'a*',
			'a.*.b',
			'a..*',
			'**',
		]) {
			expect(() => parsePermissionActionName(invalid)).toThrow(TypeError)
			expect(() => parsePermissionActionPattern(invalid)).toThrow(TypeError)
			expect(() => declaration.pattern(invalid as string)).toThrow(TypeError)
		}
	})

	it('formats and parses canonical scope ids bijectively', () => {
		const rootId = formatPermissionScopeId({ key: 'tenant.id' })
		expect(rootId).toBe('tenant.id')
		expect(parsePermissionScopeId(rootId)).toEqual({ key: 'tenant.id' })
		expect('definition' in parsePermissionScopeId(rootId)).toBe(false)

		const pluginId = formatPermissionScopeId({ definition: discordDef, key: 'channel' })
		expect(pluginId).toBe(`${formatPluginDefinitionReference(discordDef)}#channel`)
		expect(parsePermissionScopeId(pluginId)).toEqual({ definition: discordDef, key: 'channel' })

		const sourceDef = parsePluginDefinitionAddress({
			entry: { kind: 'source-entry', sourceSpace: 'workspace', path: 'src/discord.ts' },
			exportName: 'DiscordPlugin',
		})
		const sourceId = formatPermissionScopeId({ definition: sourceDef, key: 'guild.channel' })
		expect(parsePermissionScopeId(sourceId)).toEqual({
			definition: sourceDef,
			key: 'guild.channel',
		})

		for (const badKey of ['', 'bad:key', 'bad#key', 'bad..key', 'BadKey', '\ud800']) {
			expect(() => formatPermissionScopeId({ key: badKey })).toThrow(TypeError)
			expect(() => formatPermissionScopeId({ definition: discordDef, key: badKey })).toThrow(
				TypeError,
			)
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

	it('rejects computed and hidden permission data without evaluating accessors', () => {
		let reads = 0
		const computed = (key: string, target: object = {}) =>
			Object.defineProperty(target, key, {
				enumerable: true,
				get() {
					reads++
				},
			})
		const read = { description: 'Read', defaultEffect: 'deny' }
		for (const [spec, path] of [
			[computed('actions'), /actions/],
			[{ scopes: computed('project') }, /project/],
			[{ scopes: { project: computed('type') } }, /project.type/],
			[{ actions: computed('read') }, /read/],
			[{ actions: { read: computed('description') } }, /read.description/],
			[{ actions: { read: { ...read, scopes: computed('0', ['project']) } } }, /read.*scopes.*0/],
			[{ actions: Object.defineProperty({}, 'read', { value: read }) }, /read/],
			[{ actions: { [Symbol('hidden')]: read } }, /hidden/],
		] as const) {
			expect(() => definePluginPermissions(reportsRef, spec as never)).toThrow(path)
		}
		expect(() =>
			defineRootPermissionScope(
				Object.defineProperty({ key: 'team', type: String }, 'label', {
					enumerable: true,
					get() {
						reads++
						return 'Team'
					},
				}),
			),
		).toThrow(/label/)
		expect(reads).toBe(0)
	})

	it('binds frozen action, scope and pattern data eagerly to a PluginRef', () => {
		const translate = (locale?: string) => locale ?? 'Export'
		const table = {
			'report.export-details': {
				defaultEffect: 'deny',
				label: translate,
				description: 'Export report details',
			},
		} as const
		const declaration = definePluginPermissions(reportsRef, {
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

		const scope = declaration.scopes.project
		const pattern = declaration.pattern('report.*')
		expect(exported).not.toBe(table['report.export-details'])
		expect(declaration.definition).toBe(reportsRef.definitionAddress())
		for (const target of [declaration, exported, scope, pattern, declaration.all]) {
			expect(Object.isFrozen(target)).toBe(true)
			expect(Object.getOwnPropertyDescriptor(target, 'definition')?.value).toBe(reportsDef)
		}
		expect(Object.getOwnPropertyDescriptor(scope, 'scopeId')?.value).toBe(
			formatPermissionScopeId({ definition: reportsDef, key: 'project' }),
		)
		expect(pattern.pattern).toBe('report.*')

		for (const invalid of [
			null,
			{},
			Reports,
			reportsDef,
			{ definition: reportsDef },
			{ address: () => reportsDef },
		]) {
			expect(() => definePluginPermissions(invalid as never, { actions: table })).toThrow(
				/PluginRef/,
			)
		}
		expect(() =>
			definePluginPermissions(reportsRef, {
				actions: {
					'report.export-details': {
						...table['report.export-details'],
						action: 'report.override',
					} as never,
				},
			}),
		).toThrow(/Unexpected.*action/)
		expect(() =>
			definePluginPermissions(reportsRef, {
				actions: { 'report..export': table['report.export-details'] },
			}),
		).toThrow(/Invalid/)
		expect(() =>
			definePluginPermissions(reportsRef, {
				actions: {
					'report.export-details': { ...table['report.export-details'], description: '' },
				},
			}),
		).toThrow(/description/)
		expect(() =>
			definePluginPermissions(reportsRef, {
				actions: { 'report.export-details': { ...table['report.export-details'], label: '' } },
			}),
		).toThrow(/label/)
		expect(() =>
			definePluginPermissions(reportsRef, {
				actions: {
					'report.export-details': { ...table['report.export-details'], defaultEffect: undefined! },
				},
			}),
		).toThrow(/effect/i)
		expect(() => declaration.pattern('report..*')).toThrow(/Invalid/)
		expect(() => declaration.pattern('report.*.read')).toThrow(/Invalid/)

		const tenant = defineRootPermissionScope({
			key: 'tenant',
			type: String,
			label: 'Tenant',
			description: 'Global tenant',
		})
		expect(tenant.definition).toBeUndefined()
		expect(tenant.scopeId).toBe('tenant')

		const guildLabel = (locale?: string) => (locale === 'zh-CN' ? '服务器' : 'Guild')
		const discordPerms = definePluginPermissions(discordRef, {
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
		expect(discordPerms.scopes.guild.scopeId).toBe(
			formatPermissionScopeId({ definition: discordDef, key: 'guild' }),
		)
		expect(discordPerms.scopes.channel.scopeId).toBe(
			formatPermissionScopeId({ definition: discordDef, key: 'channel' }),
		)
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
			definePluginPermissions(discordRef, {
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
			definePluginPermissions(discordRef, {
				actions: {
					'mod.bad': {
						defaultEffect: 'deny',
						description: 'Bad',
						scopes: [{ key: 'forged', type: String } as never],
					},
				},
			}),
		).toThrow(/definePluginPermissions/)
		expect(() => defineRootPermissionScope({ key: 'bad.label', type: String, label: '' })).toThrow(
			/label/,
		)
		expect(() =>
			defineRootPermissionScope({ key: 'bad.desc', type: String, description: '' }),
		).toThrow(/description/)
		expect(() =>
			defineRootPermissionScope({ key: 'bad.extra', type: String, extra: true } as never),
		).toThrow(/Unexpected/)
		expect(() => defineRootPermissionScope({ key: 'bad:colon', type: String })).toThrow(TypeError)
		expect(() =>
			definePluginPermissions(discordRef, { scopes: { 'bad#hash': { type: String } } }),
		).toThrow(TypeError)
		expect(() =>
			definePluginPermissions(discordRef, {
				scopes: { channel: { key: 'other', type: BigInt } as never },
			}),
		).toThrow(/Unexpected.*key/)

		const numeric = definePluginPermissions(discordRef, {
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
		expect(() => defineRootPermissionScope({ key: '\ud800', type: String })).toThrow(TypeError)
		const integer = definePermissionSubject('integer', Number)
		expect(integer.key(-0)).toBe('integer:0')
		for (const value of [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]) {
			expect(integer.parse(integer.key(value))).toBe(value)
		}
		expect(integer.parse('integer:9007199254740992')).toBeUndefined()
		expect(() => integer.key(3.5)).toThrow(TypeError)
	})

	it('normalizes scope entries and keeps context data independent from a Host', () => {
		const { guild, channel } = definePluginPermissions(discordRef, {
			scopes: { guild: { type: BigInt }, channel: { type: Number } },
		}).scopes
		const project = definePluginPermissions(reportsRef, {
			scopes: { project: { type: String } },
		}).scopes.project
		const otherProject = definePluginPermissions(reportsRef, {
			scopes: { project: { type: String } },
		}).scopes.project
		const incompatible = definePluginPermissions(discordRef, {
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
		expect(Reflect.ownKeys(guildEntry)).toEqual([])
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
		const guild = defineRootPermissionScope({ key: 'guild', type: BigInt })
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
		const project = defineRootPermissionScope({ key: 'project', type: String })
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
		const discordChannel = definePluginPermissions(discordRef, {
			scopes: { channel: { type: BigInt, label: channelLabel, description: 'Discord channel ID' } },
		}).scopes.channel
		const slackChannel = definePluginPermissions(slackRef, {
			scopes: { channel: { type: String } },
		}).scopes.channel
		const tenant = defineRootPermissionScope({ key: 'tenant', type: String })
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
		const context = scopes.contextFromDto('discord:42', { scopes: wire })
		expect(context.get(discordChannel)).toBe(7n)
		expect(context.get(slackChannel)).toBe('C99')
		expect(context.get(tenant)).toBe('acme')
		expect(context.toScopes()).toEqual(wire)
		expect(otherCatalog.contextValues(context).get(1)).toBe(7n)
		expect(otherCatalog.contextValues(context).get(2)).toBe('C99')
		expect(scopes.resource(discordChannel.of(7n))).toEqual(wire[0])
		expect(() => scopes.contextFromDto('discord:42', { scopes: [wire[0]!, wire[0]!] })).toThrow(
			/Duplicate/,
		)

		const copiedResource = { ...wire[0]!, definition: { ...discordDef } }
		expect(
			scopes.contextFromDto('discord:42', { scopes: [copiedResource] }).get(discordChannel),
		).toBe(7n)
		expect(() =>
			scopes.contextFromDto('discord:42', { scopes: [wire[0]!, copiedResource] }),
		).toThrow(/Duplicate/)
		const controller = new AbortController()
		expect(scopes.contextFromDto('discord:42', { signal: controller.signal }).signal).toBe(
			controller.signal,
		)
	})

	it('refreshes ordinal lookups when an additional scope commits', () => {
		const dimensions = Array.from({ length: 12 }, (_, index) =>
			defineRootPermissionScope({ key: `zone.${index}`, type: Number }),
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
		const alpha = defineRootPermissionScope({ key: 'multi.alpha', type: String })
		const beta = defineRootPermissionScope({ key: 'multi.beta', type: Number })
		const extraScopes = Array.from({ length: 9 }, (_, i) =>
			defineRootPermissionScope({ key: `multi.extra_${i}`, type: Number }),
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

		const dtoCtx = catalogA.contextFromDto('user:1', { scopes: nativeCtx.toScopes() })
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
