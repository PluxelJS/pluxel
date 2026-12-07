import type { BasePlugin } from '@pluxel/core'
import { Result } from '@pluxel/core/better-result'
import {
	allOf,
	createContext,
	definePerm,
	formatScopeId,
	parseScopeId,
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
const reportProject = definePerm.scope(ReportPlugin, 'report.project', String)
const discordPerms = definePerm.plugin(DiscordPlugin, {
	scopes: {
		channel: { key: 'channel', type: BigInt },
	},
	actions: {
		send: {
			action: 'message.send',
			description: 'Send message',
			defaultEffect: 'deny',
			scopes: ['channel', tenantScope],
		},
	},
})
const actions = definePerm.actions(ReportPlugin, {
	exportDetails: {
		action: 'report.export-details',
		description: 'Export details',
		defaultEffect: 'deny',
		scopes: [reportProject, discordPerms.scopes.channel],
	},
})

definePerm.plugin(DiscordPlugin, {
	scopes: {
		channel: { key: 'channel', type: BigInt },
	},
	actions: {
		bad: {
			action: 'message.bad',
			description: 'Bad',
			defaultEffect: 'deny',
			// @ts-expect-error Unknown local scope name is rejected at compile time.
			scopes: ['missing'],
		},
	},
})

export async function permissionTypes(perm: Perm) {
	const project = perm.registerScope(reportProject)
	const channel = perm.registerScope(discordPerms.scopes.channel)
	const registered = perm.register(discordPerms)
	const channelFromPlugin: Perm.ScopeKey<bigint, 'channel'> = registered.scopes.channel
	const sendHandle: Perm.Handle<'message.send'> = registered.actions.send
	const sendDef: ActionDef<'message.send'> = discordPerms.actions.send
	const modPattern: ActionPatternDef = discordPerms.pattern('message.*')
	const allPattern: ActionPatternDef = discordPerms.all
	const standalonePattern: ActionPatternDef = definePerm.pattern(ReportPlugin, 'report.*')
	const declCheck: PluginPermissionDeclaration = discordPerms
	const scopeId: string = formatScopeId(ReportPlugin.address(), 'report.project')
	const parsed: ScopeAddress = parseScopeId(scopeId)

	const entries: readonly Perm.ScopeEntry[] = [
		[project, 'A'],
		[channel, 7n],
		discordPerms.scopes.channel.of(9n),
		project.of('B'),
	]
	const context = createContext('discord:42', { scopes: entries })
	const handles = perm.registerActions(actions)
	const action: 'report.export-details' = handles.exportDetails.action
	const value: bigint | undefined = context
		.with([project, 'A'], [channel, 7n])
		.get(discordPerms.scopes.channel)
	const selector: Perm.ScopeSelector = allOf(
		reportProject.eq('A'),
		discordPerms.scopes.channel.oneOf([1n, 2n]),
		project.eq('B'),
	)
	await perm.can(handles.exportDetails, context)
	await perm.can(actions.exportDetails, context)
	await perm.can(discordPerms.actions.send, context)
	const report = perm.protect({
		action: handles.exportDetails,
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
	await perm.can(handles.exportDetails)
	perm.protect({
		// @ts-expect-error Protected operations require an owner-bound handle, not a static ActionDef.
		action: actions.exportDetails,
		execute: () => Result.ok('nope'),
	})
	const view = await perm.access(context)
	view.can(handles.exportDetails)
	view.can(discordPerms.actions.send)
	// @ts-expect-error A business view rejects plain addresses.
	view.can({ definition: handles.exportDetails.definition, action })
	// @ts-expect-error A business view cannot be widened into an address reader.
	const byAddress: Perm.Access<PermissionEngine.Address> = view
	return {
		action,
		value,
		direct,
		mixed,
		mixedDef,
		byAddress,
		channelFromPlugin,
		sendHandle,
		sendDef,
		modPattern,
		allPattern,
		standalonePattern,
		declCheck,
		parsed,
		selector,
	}
}
