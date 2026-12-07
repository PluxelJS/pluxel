import type { BasePlugin } from '@pluxel/core'
import { Result } from '@pluxel/core/better-result'
import {
	allOf,
	createContext,
	definePerm,
	formatScopeId,
	parseScopeId,
	permissions,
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
	scopes: {
		channel: { type: BigInt },
	},
	actions: {
		'message.send': {
			description: 'Send message',
			defaultEffect: 'deny',
			scopes: ['channel', tenantScope],
		},
	},
})
const reportPerms = definePerm.plugin(ReportPlugin, {
	scopes: {
		'report.project': {
			type: String,
			label: (locale) => (locale === 'zh-CN' ? '项目' : 'Project'),
		},
	},
	actions: {
		'report.export-details': {
			label: (locale) => (locale === 'zh-CN' ? '导出' : 'Export'),
			description: 'Export details',
			defaultEffect: 'deny',
			scopes: ['report.project', discordPerms.scopes.channel],
		},
	},
})
const reportProject = reportPerms.scopes['report.project']

definePerm.plugin(DiscordPlugin, {
	scopes: {
		channel: { type: BigInt },
	},
	actions: {
		'message.bad': {
			description: 'Bad',
			defaultEffect: 'deny',
			// @ts-expect-error Unknown local scope name is rejected at compile time.
			scopes: ['missing'],
		},
	},
})

export async function permissionTypes(perm: Perm, discord: Perm) {
	const {
		actions: handles,
		scopes: { 'report.project': project },
	} = perm.register(reportPerms)
	const registered = discord.register(discordPerms)
	const channel: Perm.ScopeKey<bigint, 'channel'> = registered.scopes.channel
	const sendHandle: Perm.Handle<'message.send'> = registered.actions['message.send']
	const sendDef: ActionDef<'message.send'> = discordPerms.actions['message.send']
	const modPattern: ActionPatternDef = discordPerms.pattern('message.*')
	const allPattern: ActionPatternDef = discordPerms.all
	const reportPattern: ActionPatternDef = reportPerms.pattern('report.*')
	const declCheck: PluginPermissionDeclaration = discordPerms
	const scopeId: string = formatScopeId(ReportPlugin.address(), 'report.project')
	const parsed: ScopeAddress = parseScopeId(scopeId)

	const entries: readonly Perm.ScopeEntry[] = [[project, 'A'], channel.of(7n)]
	const context = createContext('discord:42', { scopes: entries })
	const action: 'report.export-details' = handles['report.export-details'].action
	const value: bigint | undefined = context
		.with([project, 'A'], [channel, 7n])
		.get(discordPerms.scopes.channel)
	const selector: Perm.ScopeSelector = allOf(
		reportProject.eq('A'),
		discordPerms.scopes.channel.oneOf([1n, 2n]),
		tenantScope.eq('acme'),
	)
	await perm.can(handles['report.export-details'], context)
	await perm.can(reportPerms.actions['report.export-details'], context)
	await perm.can(discordPerms.actions['message.send'], context)
	const report = perm.protect({
		action: handles['report.export-details'],
		scope: { key: reportProject, fromInput: 'project' },
		execute: ({ project }: { project: string }, run) => {
			run.signal.throwIfAborted()
			return Result.ok(project)
		},
	})
	const direct: Result<string, { readonly code: 'FORBIDDEN'; readonly message: string }> =
		await report.execute({ project: 'A' }, context)

	createContext('discord:42', {
		scopes: [
			[project, 'A'],
			// @ts-expect-error A bigint key requires a bigint event value.
			[channel, '7'],
		],
	})
	createContext('discord:42', {
		scopes: [
			// @ts-expect-error A static bigint scope requires a bigint event value.
			[discordPerms.scopes.channel, '7'],
		],
	})
	// @ts-expect-error A static bigint scope .of() requires a bigint value.
	discordPerms.scopes.channel.of('7')
	// @ts-expect-error A bigint key requires a bigint event value.
	context.with(channel, '7')
	// @ts-expect-error A static bigint scope requires a bigint event value.
	context.with(discordPerms.scopes.channel, '7')
	// @ts-expect-error A bigint key requires a bigint event value in a batch as well.
	context.with([project, 'A'], [channel, '7'])
	// @ts-expect-error A key's value parameter must remain invariant.
	const mixed: Perm.ScopeKey<string | bigint> = channel
	// @ts-expect-error A static ScopeDef's value parameter must remain invariant.
	const mixedDef: ScopeDef<string | bigint> = discordPerms.scopes.channel
	// @ts-expect-error An authorized business operation requires context.
	await perm.can(handles['report.export-details'])
	perm.protect({
		// @ts-expect-error Protected operations require an owner-bound handle, not a static ActionDef.
		action: reportPerms.actions['report.export-details'],
		execute: () => Result.ok('nope'),
	})
	const view = await perm.access(context)
	view.can(handles['report.export-details'])
	view.can(discordPerms.actions['message.send'])
	// @ts-expect-error A business view rejects plain addresses.
	view.can({ definition: handles['report.export-details'].definition, action })
	// @ts-expect-error A business view cannot be widened into an address reader.
	const byAddress: Perm.Access<PermissionEngine.Address> = view
	return {
		action,
		value,
		direct,
		mixed,
		mixedDef,
		byAddress,
		channel,
		sendHandle,
		sendDef,
		modPattern,
		allPattern,
		reportPattern,
		declCheck,
		parsed,
		selector,
	}
}
