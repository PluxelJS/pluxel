import { Result } from '@pluxel/core/better-result'
import {
	createContext,
	definePerm,
	type Perm,
	type PermissionEngine,
} from '@pluxel/services/permissions'

const reportProject = definePerm.scope('report.project', String)
const discordChannel = definePerm.scope('discord.channel', BigInt)
const actions = definePerm.actions({
	exportDetails: {
		action: 'report.export-details',
		description: 'Export details',
		defaultEffect: 'deny',
	},
})

export async function permissionTypes(perm: Perm) {
	const project = perm.registerScope(reportProject)
	const channel = perm.registerScope(discordChannel)
	const entries: readonly Perm.ScopeEntry[] = [
		[project, 'A'],
		[channel, 7n],
	]
	const context = createContext('discord:42', { scopes: entries })
	const handles = perm.registerActions(actions)
	const action: 'report.export-details' = handles.exportDetails.action
	const value: bigint | undefined = context.with([project, 'A'], [channel, 7n]).get(channel)
	await perm.can(handles.exportDetails, context)
	const report = perm.protect({
		action: handles.exportDetails,
		scope: { key: project, fromInput: 'project' },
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
	// @ts-expect-error A bigint key requires a bigint event value.
	context.with(channel, '7')
	// @ts-expect-error A bigint key requires a bigint event value in a batch as well.
	context.with([project, 'A'], [channel, '7'])
	// @ts-expect-error A key's value parameter must remain invariant.
	const mixed: Perm.ScopeKey<string | bigint> = channel
	// @ts-expect-error An authorized business operation requires context.
	await perm.can(handles.exportDetails)
	// @ts-expect-error A static declaration is not an owner-bound handle.
	await perm.can(actions.exportDetails, context)
	const view = await perm.access(context)
	// @ts-expect-error A business view only checks its own registered handles.
	view.can({ definition: handles.exportDetails.definition, action })
	// @ts-expect-error A handle-bound view cannot be widened into an address reader.
	const byAddress: Perm.Access<PermissionEngine.Address> = view
	return { action, value, direct, mixed, byAddress }
}
