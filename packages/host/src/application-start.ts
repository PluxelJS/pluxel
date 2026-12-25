import type { PluginApplyReport } from './coordinator'
import type { HostApplication, PluginHost } from './host'
import { readUnreadyHostStatus, type HostPluginStatusOverview } from './status'
import type { HostStartupContext } from './node-application'

/** Settled startup facts. This snapshot is not a continuing health guarantee. */
export type HostApplicationStartup<Startup = HostStartupContext> = Readonly<{
	host: PluginHost
	startup: Startup
	report: PluginApplyReport
	status: HostPluginStatusOverview
}>

/** The application did not accept its settled startup; its Host has been closed before rejection. */
export class HostApplicationStartupError extends Error {
	override readonly name = 'HostApplicationStartupError'
	readonly code = 'startup_rejected' as const
	constructor(
		readonly report: PluginApplyReport,
		readonly status: HostPluginStatusOverview,
	) {
		const unavailable = status.statuses.filter(
			(node) => node.desiredState === 'running' && node.lifecycleState !== 'running',
		)
		super(
			'[host] Application startup rejected' +
				(unavailable.length > 0
					? ': ' +
						unavailable
							.map(
								(node) =>
									`${node.displayName}: ${node.issues.map((issue) => issue.message).join('; ') || 'not running'}`,
							)
							.join('; ')
					: ' by the application'),
		)
	}
}

/** The caller owns rollback and invokes this after attachments are ready and before Plugin admission. */
export async function prepareHostApplication<Startup>(
	application: Pick<HostApplication<Startup>, 'prepare'> & { readonly startup: Startup },
	host: PluginHost,
): Promise<void> {
	await application.prepare?.({ host, startup: application.startup })
}

/** @internal Run once for a fresh, attached Host. Native and bundled launchers share this boundary. */
export async function startHostApplication<Startup>(
	application: Pick<HostApplication<Startup>, 'prepare' | 'acceptStartup' | 'launch'> & {
		readonly startup: Startup
	},
	host: PluginHost,
	signal?: AbortSignal,
): Promise<PluginApplyReport> {
	try {
		signal?.throwIfAborted()
		await prepareHostApplication(application, host)
		signal?.throwIfAborted()
		const report = await host.start(signal ? { signal } : undefined)
		signal?.throwIfAborted()
		if (application.acceptStartup) {
			const status = await host.status(signal ? { signal } : undefined)
			signal?.throwIfAborted()
			const accepted = await application.acceptStartup({
				host,
				startup: application.startup,
				report,
				status,
			})
			if (typeof accepted !== 'boolean')
				throw new TypeError('[host] Application acceptStartup must return a boolean')
			if (!accepted) throw new HostApplicationStartupError(report, status)
		} else {
			const status = await readUnreadyHostStatus(host.ctx, startupRecoveryNodes(host.ctx, report))
			if (status) throw new HostApplicationStartupError(report, status)
		}
		signal?.throwIfAborted()
		await application.launch?.({ host, startup: application.startup })
		return report
	} catch (error) {
		const [cleanup] = await Promise.allSettled([host.close()])
		if (
			cleanup.status === 'rejected' &&
			error !== cleanup.reason &&
			!(error instanceof AggregateError && error.errors.includes(cleanup.reason))
		)
			throw new AggregateError(
				[error, cleanup.reason],
				'[host] Application startup and cleanup failed',
				{
					cause: error,
				},
			)
		throw error
	}
}
import { pluginNodeIndexKey, type Context } from '@pluxel/core'
import { requireConfigService } from '@pluxel/core/internal'
import { projectPluginApplyReport } from './apply-report'
import type { HostConfigStore } from './config-store'

function startupRecoveryNodes(ctx: Context, report: PluginApplyReport): ReadonlySet<string> {
	const result = new Set<string>()
	const config = requireConfigService(ctx) as HostConfigStore
	if (!config.isolateInvalidStartup || report.core.status !== 'committed') return result
	const projected = projectPluginApplyReport(ctx, report).core
	if (projected.status !== 'committed') return result
	const issues = projected.summary.lifecycleReport.issues
	const independentFailures = new Set<string>()
	for (const issue of issues) {
		const key = pluginNodeIndexKey(issue.plugin)
		if (issue.kind === 'config_failed' && config.startupConfigRejected(issue.plugin))
			result.add(key)
		else if (issue.kind !== 'dependency_blocked' || !issue.blockedBy) independentFailures.add(key)
	}
	for (const key of independentFailures) result.delete(key)
	let changed: boolean
	do {
		changed = false
		for (const issue of issues) {
			if (
				issue.kind !== 'dependency_blocked' ||
				!issue.blockedBy ||
				!result.has(pluginNodeIndexKey(issue.blockedBy))
			)
				continue
			const key = pluginNodeIndexKey(issue.plugin)
			if (result.has(key) || independentFailures.has(key)) continue
			result.add(key)
			changed = true
		}
	} while (changed)
	return result
}
