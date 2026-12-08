import type { BasePlugin } from '@pluxel/core'
import {
	allOf,
	createContext,
	definePerm,
	formatScopeId,
	ForbiddenError,
	parseScopeId,
	PermissionEngineError,
	permissions,
	permContext,
	type ActionDef,
	type ActionPatternDef,
	type Perm,
	type PermissionEngine,
	type PluginPermissionDeclaration,
	type ScopeAddress,
	type ScopeDef,
} from '@pluxel/services/permissions'

declare class ReportPlugin extends BasePlugin {}
declare class DiscordPlugin extends BasePlugin {}

const tenantScope = definePerm.rootScope('tenant', String)
permissions({ scopes: [tenantScope] })

const discordPerms = definePerm.plugin(DiscordPlugin, {
	scopes: { channel: { type: BigInt } },
	actions: {
		send: { description: 'Send message', defaultEffect: 'deny', scopes: ['channel', tenantScope] },
	},
})
const reportPerms = definePerm.plugin(ReportPlugin, {
	scopes: {
		project: { type: String, label: (locale) => (locale === 'zh-CN' ? '项目' : 'Project') },
	},
	actions: {
		export: {
			label: (locale) => (locale === 'zh-CN' ? '导出' : 'Export'),
			description: 'Export details',
			defaultEffect: 'deny',
			scopes: ['project', discordPerms.scopes.channel],
		},
	},
})

definePerm.plugin(DiscordPlugin, {
	scopes: { channel: { type: BigInt } },
	actions: {
		bad: {
			description: 'Bad',
			defaultEffect: 'deny',
			// @ts-expect-error Action scopes reference an existing local name.
			scopes: ['missing'],
		},
	},
})

export async function permissionTypes(perm: Perm, discord: Perm) {
	const denied: 'ForbiddenError' = new ForbiddenError({ message: 'Denied' })._tag
	const unavailable = new PermissionEngineError('NOT_READY', 'Policy is unavailable')
	const registered: void = perm.register(reportPerms)
	discord.register(discordPerms)
	const channel: ScopeDef<bigint, 'channel'> = discordPerms.scopes.channel
	const project = reportPerms.scopes.project
	const sendDef: ActionDef<'send'> = discordPerms.actions.send
	const pattern: ActionPatternDef = discordPerms.pattern('message.*')
	const allPattern: ActionPatternDef = discordPerms.all
	const declCheck: PluginPermissionDeclaration = discordPerms
	const scopeId: string = formatScopeId(ReportPlugin.address(), 'project')
	const parsed: ScopeAddress = parseScopeId(scopeId)

	const entries: readonly Perm.ScopeEntry[] = [project.of('A'), channel.of(7n)]
	const context = createContext('discord:42', { scopes: entries })
	const action: 'export' = reportPerms.actions.export.action
	const value: bigint | undefined = context.with(project.of('A'), channel.of(7n)).get(channel)
	const selector: Perm.ScopeSelector = allOf(
		project.eq('A'),
		channel.oneOf([1n, 2n]),
		tenantScope.eq('acme'),
	)
	await perm.can(reportPerms.actions.export, context)
	await perm.can(discordPerms.actions.send, context)

	const entry = permContext.of(context)
	// @ts-expect-error A permission entry requires a native context.
	permContext.of({ subjectKey: 'discord:42' })

	// @ts-expect-error A scope entry is created with scope.of, never a tuple.
	createContext('discord:42', { scopes: [[channel, 7n]] })
	// @ts-expect-error A scope entry is opaque.
	createContext('discord:42', { scopes: [{}] })
	// @ts-expect-error A bigint scope accepts bigint native values.
	channel.of('7')
	// @ts-expect-error A bigint scope accepts bigint native values.
	context.with(channel, '7')
	// @ts-expect-error An appended scope entry cannot be a tuple.
	context.with([project, 'A'], [channel, 7n])
	// @ts-expect-error A ScopeDef's value parameter remains invariant.
	const mixedDef: ScopeDef<string | bigint> = channel
	// @ts-expect-error An authorized operation requires context.
	await perm.can(reportPerms.actions.export)
	const view = await perm.access(context)
	view.can(reportPerms.actions.export)
	view.can(discordPerms.actions.send)
	// @ts-expect-error A business view rejects plain addresses.
	view.can({ definition: reportPerms.actions.export.definition, action })
	// @ts-expect-error A business view cannot be widened into an address reader.
	const byAddress: Perm.Access<PermissionEngine.Address> = view
	return {
		denied,
		unavailable,
		action,
		value,
		entry,
		mixedDef,
		byAddress,
		channel,

		sendDef,
		pattern,
		allPattern,
		declCheck,
		parsed,
		selector,
	}
}
