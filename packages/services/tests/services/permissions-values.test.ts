import { describe, expect, it } from 'vitest'
import { allOf, createContext, definePerm } from '../../src/permissions'
import { assertPermissionContext } from '../../src/permissions/context'
import {
	ScopeRegistry,
	type ScopeDefinition,
	type ScopeRegistration,
	type ScopeValue,
} from '../../src/permissions/scope'

function hostScopes() {
	const registry = new ScopeRegistry()
	const byName = new Map<string, ScopeRegistration>()
	return {
		registry,
		register<T extends ScopeValue>(declaration: ScopeDefinition<T>) {
			const scope = registry.reserve(declaration)
			registry.commit(scope)
			byName.set(scope.name, scope)
			return scope.key
		},
		catalog: () => registry.snapshot(byName),
	}
}

describe('permission values', () => {
	it('validates and owns action declarations', () => {
		const translate = (locale?: string) => locale ?? 'Export'
		const table = {
			export: { action: 'report.export-details', defaultEffect: 'deny', description: translate },
		} as const
		const declaration = definePerm.actions(table)
		expect(declaration.export).toEqual(table.export)
		expect(declaration.export).not.toBe(table.export)
		expect(Object.isFrozen(declaration)).toBe(true)
		expect(Object.isFrozen(declaration.export)).toBe(true)
		expect(() => definePerm.actions({ ...table, duplicate: table.export })).toThrow(/Duplicate/)
		expect(() =>
			definePerm.actions({ export: { ...table.export, action: 'report..export' } }),
		).toThrow(/Invalid/)
		expect(() => definePerm.actions({ export: { ...table.export, description: '' } })).toThrow(
			/description/,
		)
		expect(() =>
			definePerm.actions({ export: { ...table.export, defaultEffect: undefined! } }),
		).toThrow(/effect/i)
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
		expect(() => definePerm.scope('\ud800', String)).toThrow(TypeError)
		const integer = definePerm.subject('integer', Number)
		expect(integer.key(-0)).toBe('integer:0')
		for (const value of [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]) {
			expect(integer.parse(integer.key(value))).toBe(value)
		}
		expect(integer.parse('integer:9007199254740992')).toBeUndefined()
		expect(() => integer.key(3.5)).toThrow(TypeError)
	})

	it('appends native dimensions without changing the original context', () => {
		const local = hostScopes()
		const foreign = hostScopes()
		const guild = definePerm.scope('discord.guild', BigInt)
		const localGuild = local.register(guild)
		const foreignGuild = foreign.register(guild)
		const project = local.register(definePerm.scope('report.project', String))
		const channel = local.register(definePerm.scope('discord.channel', Number))
		const device = local.register(definePerm.scope('discord.device', String))
		const page = local.register(definePerm.scope('report.page', Number))
		const origin = createContext('discord:42')
		const context = origin.with([localGuild, 90071992547409921n], [channel, -0]).with(project, 'A')
		expect(context.subjectKey).toBe('discord:42')
		expect(context.with(channel, 0)).toBe(context)
		expect(context.get(channel)).toBe(0)
		expect(context.get(localGuild)).toBe(90071992547409921n)
		expect(context.toScopes()).toEqual([
			{ key: 'discord.channel', value: '0' },
			{ key: 'discord.guild', value: '90071992547409921' },
			{ key: 'report.project', value: 'A' },
		])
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
		expect(() => assertPermissionContext({ ...context })).toThrow(TypeError)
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
		const key = local.register(definePerm.scope('project', String))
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
		const declaration = definePerm.scope('project', String)
		const candidate = registry.reserve(declaration)
		const peer = registry.reserve(declaration)
		expect(peer.key).toBe(candidate.key)
		const context = createContext('discord:42', { scopes: [[candidate.key, 'A']] })
		expect(registry.contextStatus(context)).toBe('pending')
		const before = registry.snapshot(new Map())
		const after = registry.snapshot(new Map([[candidate.name, candidate]]))
		registry.release(candidate)
		expect(registry.contextStatus(context)).toBe('pending')
		registry.commit(peer)
		expect(registry.contextStatus(context)).toBe('ready')
		expect(before.scope('project')).toBeUndefined()
		expect(after.scope('project')?.codec.name).toBe('stringId')
		registry.release(peer)
		expect(registry.reserve(declaration).key).toBe(candidate.key)
		const pending = registry.reserve(definePerm.scope('waiting', BigInt))
		const lost = registry.reserve(definePerm.scope('lost', String))
		const invalid = context.with([pending.key, 1n], [lost.key, 'B'])
		registry.release(lost)
		const replacement = registry.reserve(definePerm.scope('lost', String))
		expect(replacement.key).not.toBe(lost.key)
		expect(() => registry.contextStatus(invalid)).toThrow(/Revoked/)
		expect(() => invalid.toScopes()).toThrow(/Revoked/)
		expect(() => createContext('discord:42').with(lost.key, 'B')).toThrow(/Revoked/)
	})

	it('round-trips canonical management selectors and context DTOs', () => {
		const local = hostScopes()
		const foreign = hostScopes()
		const channel = definePerm.scope('discord.channel', BigInt)
		const localChannel = local.register(channel)
		const foreignChannel = foreign.register(channel)
		const project = local.register(definePerm.scope('report.project', String))
		const scopes = local.catalog()
		const selector = allOf(project.eq('A'), localChannel.oneOf([10n, 7n, 10n]))
		const dto = [
			{ key: 'discord.channel', values: ['10', '7'] },
			{ key: 'report.project', values: ['A'] },
		]
		expect(scopes.serialize(selector)).toEqual(dto)
		expect(scopes.serialize(scopes.selectorFromDto(dto))).toEqual(dto)
		expect(() => allOf(selector, project.eq('A'))).toThrow(/Duplicate/)
		expect(() => allOf(project.eq('A'), foreignChannel.eq(7n))).toThrow(TypeError)
		expect(() => scopes.serialize(foreignChannel.eq(7n))).toThrow(TypeError)
		expect(() => scopes.selectorFromDto([{ key: 'discord.channel', values: ['07'] }])).toThrow(
			TypeError,
		)
		expect(() =>
			scopes.selectorFromDto([
				{ key: 'discord.channel', values: ['7'] },
				{ key: 'discord.channel', values: ['8'] },
			]),
		).toThrow(/Duplicate/)
		expect(() =>
			scopes.selectorFromDto([{ key: 'discord.channel', values: Array(129).fill('7') }]),
		).toThrow(TypeError)
		const wire = [
			{ key: 'discord.channel', value: '7' },
			{ key: 'report.project', value: 'A' },
		]
		const context = scopes.contextFromDto('discord:42', wire)
		expect(context.get(localChannel)).toBe(7n)
		expect(context.toScopes()).toEqual(wire)
		expect(scopes.contextValues(context).get(scopes.scope('discord.channel')!.ordinal)).toBe(7n)
		expect(() => scopes.contextFromDto('discord:42', [wire[0]!, wire[0]!])).toThrow(/Duplicate/)
	})
})
