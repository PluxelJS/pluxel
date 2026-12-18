import {
	pluginNodeIndexKey,
	formatPluginNodeReference,
	type Context,
	type PluginLifecycleIssue,
	type PluginNodeAddress,
} from '@pluxel/core'
import { requirePluginService } from '@pluxel/core/internal'
export type HostPluginLifecycleDiagnostic = Readonly<{
	plugin: PluginNodeAddress
	kind: PluginLifecycleIssue['kind']
	message: string
	attachment?: NonNullable<PluginLifecycleIssue['error']>['attachment']
	partPath?: readonly string[]
}>

const lifecycleIssues = new WeakMap<Context['root'], Map<string, HostPluginLifecycleDiagnostic>>()

export function readHostPluginLifecycleIssues(
	ctx: Context,
): readonly HostPluginLifecycleDiagnostic[] {
	return Array.from(lifecycleIssues.get(ctx.root)?.values() ?? [])
}

export function installHostPluginDiagnostics(ctx: Context): void {
	const root = ctx.root
	const registry = requirePluginService(root)
	const retained = new Map<string, HostPluginLifecycleDiagnostic>()
	lifecycleIssues.set(root, retained)
	const unsubscribe = registry.subscribeCommitted((summary) => {
		const newIssues = summary.lifecycleReport.issues
		if (retained.size === 0 && newIssues.length === 0) return
		const current = registry.lastCommit === summary
		if (current && retained.size > 0) {
			const changed = new Set(
				summary.pluginChanges.availabilityChanged.map((node) =>
					pluginNodeIndexKey(registry.nodeAddressOf(node)),
				),
			)
			for (const [id, issue] of retained) {
				if (!registry.isMaterialized(issue.plugin)) retained.delete(id)
				else if (registry.isRunning(issue.plugin)) {
					const target = issue.attachment?.target
					const samePair =
						issue.kind === 'attachment_setup_failed' &&
						target &&
						!changed.has(pluginNodeIndexKey(issue.plugin)) &&
						!changed.has(pluginNodeIndexKey({ definition: target, variant: 'default' }))
					if (!samePair) retained.delete(id)
				}
			}
		}
		for (const issue of newIssues) {
			const address = registry.nodeAddressOf(issue.plugin)
			if (current && registry.isMaterialized(address)) {
				const id = JSON.stringify([pluginNodeIndexKey(address), issue.kind, issue.message])
				retained.set(
					id,
					Object.freeze({
						plugin: address,
						kind: issue.kind,
						message: issue.message,
						...(issue.error?.attachment && {
							attachment: issue.error.attachment,
							partPath: issue.error.partPath,
						}),
					}),
				)
			}
			const pluginReference = formatPluginNodeReference(address)
			root.logger.error(
				'Plugin lifecycle operation failed ({kind}) [{pluginReference}]: {message}',
				{
					plugin: address,
					pluginReference,
					phase: issue.phase,
					kind: issue.kind,
					message: issue.message,
					error: issue.error,
				},
			)
		}
	})
	root.effects.defer(
		() => {
			unsubscribe()
			lifecycleIssues.delete(root)
		},
		{ tag: 'PluginLifecycleDiagnostics', phase: 'shutdown' },
	)
}
