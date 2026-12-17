import {
	type BasePlugin,
	type PluginContext,
	type RootContext,
	definePluginRef,
} from '@pluxel/core'
import {
	allOfScopes,
	createPermContext,
	defineRootPermissionScope,
	definePluginPermissions,
	formatPermissionScopeId,
	ForbiddenError,
	parsePermissionScopeId,
	PermissionEngineError,
	permissions,
	permContext,
	Perm,
	PermissionEngine,
} from '@pluxel/services/permissions'

declare class ReportPlugin extends BasePlugin {}
declare class DiscordPlugin extends BasePlugin {}

const DiscordRef = definePluginRef<DiscordPlugin>()
const ReportRef = definePluginRef<ReportPlugin>()

const tenantScope = defineRootPermissionScope({ key: 'tenant', type: String })
permissions({ scopes: [tenantScope] })

const discordPerms = definePluginPermissions(DiscordRef, {
	scopes: { channel: { type: BigInt } },
	actions: {
		send: { description: 'Send message', defaultEffect: 'deny', scopes: ['channel', tenantScope] },
	},
})
const reportPerms = definePluginPermissions(ReportRef, {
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

definePluginPermissions(DiscordRef, {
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

// @ts-expect-error A class is not a static permission owner.
definePluginPermissions(ReportPlugin, {})
// @ts-expect-error Wire addresses cannot declare ownership.
definePluginPermissions(ReportRef.definitionAddress(), {})
// @ts-expect-error A structural lookalike is not a PluginRef.
definePluginPermissions({ definition: ReportRef.definitionAddress() }, {})

export async function permissionTypes(perm: Perm, discord: Perm) {
	const denied: 'ForbiddenError' = new ForbiddenError({ message: 'Denied' })._tag
	const unavailable = new PermissionEngineError({
		reason: 'not_ready',
		message: 'Policy is unavailable',
	})
	const registered: void = perm.register(reportPerms)
	discord.register(discordPerms)
	const channel: Perm.Scope<bigint, 'channel'> = discordPerms.scopes.channel
	const project = reportPerms.scopes.project
	const sendDef: Perm.Action<'send'> = discordPerms.actions.send
	const pattern: Perm.ActionPattern = discordPerms.pattern('message.*')
	const allPattern: Perm.ActionPattern = discordPerms.all
	const declCheck: Perm.PluginDeclaration = discordPerms
	const scopeId: string = formatPermissionScopeId({
		definition: ReportPlugin.definitionAddress(),
		key: 'project',
	})
	const parsed: Perm.ScopeAddress = parsePermissionScopeId(scopeId)

	const entries: readonly Perm.ScopeEntry[] = [project.of('A'), channel.of(7n)]
	const context = createPermContext('discord:42', { scopes: entries })
	const action: 'export' = reportPerms.actions.export.action
	const value: bigint | undefined = context.with(project.of('A'), channel.of(7n)).get(channel)
	const selector: Perm.ScopeSelector = allOfScopes(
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
	createPermContext('discord:42', { scopes: [[channel, 7n]] })
	// @ts-expect-error A scope entry is opaque.
	createPermContext('discord:42', { scopes: [{}] })
	// @ts-expect-error A bigint scope accepts bigint native values.
	channel.of('7')
	// @ts-expect-error A bigint scope accepts bigint native values.
	context.with(channel, '7')
	// @ts-expect-error An appended scope entry cannot be a tuple.
	context.with([project, 'A'], [channel, 7n])
	// @ts-expect-error A Perm.Scope's value parameter remains invariant.
	const mixedDef: Perm.Scope<string | bigint> = channel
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

export function permissionServiceAccess(root: RootContext, pluginCtx: PluginContext) {
	// @ts-expect-error Perm is owner-only and unavailable on RootContext.
	root.service(Perm)
	// @ts-expect-error PermissionEngine is owner-only and unavailable on RootContext.
	root.service(PermissionEngine)
	const ownerPerm: Perm = pluginCtx.service(Perm)
	const ownerEngine: PermissionEngine = pluginCtx.service(PermissionEngine)
	return { ownerPerm, ownerEngine }
}
