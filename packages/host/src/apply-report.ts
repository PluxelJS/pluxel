import {
	parsePluginDefinitionAddress,
	parsePluginNodeAddress,
	type CommitSummary,
	type Context,
	type PluginNodeAddress,
	type PluginDefinitionAddress,
	type PluginLifecycleIssueKind,
	type PluginLifecycleIssuePhase,
} from '@pluxel/core'
import { requirePluginService } from '@pluxel/core/internal'
import type { PluginApplyReport } from './coordinator'
import type { PluginReconciliationIssue } from './reconcile'
import type { HostPolicyField } from './policy'
import type { HostPersistenceResult } from './persistence'
import {
	readHostConfigState,
	type HostDeploymentReloadResult,
	type HostDeploymentState,
	type HostPluginConfigResult,
} from './config'
import { DeploymentRevisionConflict } from './document-storage'
import type { HostPolicyResult } from './policy-management'
export type PluginApplyLifecycleErrorInfo = Readonly<{
	name: string
	message: string
	stack?: string
	cause?: string
	partPath?: readonly string[]
	attachment?: Readonly<{ target: PluginDefinitionAddress; site: number }>
}>

export type PluginApplyLifecycleIssue = Readonly<{
	plugin: PluginNodeAddress
	phase: PluginLifecycleIssuePhase
	kind: PluginLifecycleIssueKind
	message: string
	error?: PluginApplyLifecycleErrorInfo
	blockedBy?: PluginNodeAddress
}>

export type PluginApplyCommitSummary = Readonly<{
	pluginChanges: Readonly<{
		added: readonly PluginNodeAddress[]
		replaced: readonly Readonly<{ from: PluginNodeAddress; to: PluginNodeAddress }>[]
		removed: readonly PluginNodeAddress[]
		restarted: readonly PluginNodeAddress[]
		availabilityChanged: readonly PluginNodeAddress[]
	}>
	runtimeUpdate: Readonly<{ reason?: string }>
	lifecycleReport: Readonly<{
		ok: boolean
		issues: readonly PluginApplyLifecycleIssue[]
	}>
}>

/** Address-only control-plane report safe to serialize to browser and worker realms. */
export type PluginApplyReportSnapshot = Readonly<{
	persistence: HostPersistenceResult
	writtenFields: readonly HostPolicyField[]
	catalogRevision: number
	policyRevision: number
	reconciliation: readonly PluginReconciliationIssue[]
	core:
		| Readonly<{ status: 'unchanged' }>
		| Readonly<{ status: 'committed'; summary: PluginApplyCommitSummary }>
}>

export type DeploymentReloadSnapshot = Omit<HostDeploymentReloadResult, 'report'> &
	Readonly<{
		report: PluginApplyReportSnapshot
	}>

export type DeploymentReloadFailure = Readonly<{
	code: 'deployment_revision_conflict' | 'deployment_rejected'
	message: string
	document: HostDeploymentState['document']
}>

export function projectDeploymentReload(
	ctx: Context,
	result: HostDeploymentReloadResult,
): DeploymentReloadSnapshot {
	return Object.freeze({ ...result, report: projectPluginApplyReport(ctx, result.report) })
}

export function describeDeploymentReloadFailure(
	ctx: Context,
	error: unknown,
): DeploymentReloadFailure | undefined {
	const { document } = readHostConfigState(ctx)
	if (error instanceof DeploymentRevisionConflict)
		return { code: 'deployment_revision_conflict', message: error.message, document }
	if (document.state === 'rejected')
		return {
			code: 'deployment_rejected',
			message: document.error ?? 'Deployment was rejected',
			document,
		}
	return undefined
}

/** The configuration domain result with an address-only report for every control-plane consumer. */
export function projectPluginConfigResult<O extends object = Readonly<Record<string, unknown>>>(
	ctx: Context,
	result: HostPluginConfigResult<PluginApplyReport, O>,
): HostPluginConfigResult<PluginApplyReportSnapshot, O> {
	if (result.ok === false) return result
	const report = result.report ? projectPluginApplyReport(ctx, result.report) : undefined
	if (result.application === 'saved-not-applied') {
		const { report: _ignored, ...snapshot } = result
		return { ...snapshot, ...(report ? { report } : {}) }
	}
	const { report: _ignored, ...snapshot } = result
	return { ...snapshot, ...(report ? { report } : {}) }
}

/** The policy domain result with the same address-only lifecycle report. */
export function projectHostPolicyResult(
	ctx: Context,
	result: HostPolicyResult,
): HostPolicyResult<PluginApplyReportSnapshot> {
	if (result.ok === false) return result
	const { report, ...snapshot } = result
	return { ...snapshot, ...(report ? { report: projectPluginApplyReport(ctx, report) } : {}) }
}

/** Projects Core identities once for every Host control-plane consumer. */
export function projectPluginApplyReport(
	ctx: Context,
	report: PluginApplyReport<CommitSummary>,
): PluginApplyReportSnapshot {
	const plugins = requirePluginService(ctx)
	const summary = report.core.status === 'committed' ? report.core.summary : undefined
	return Object.freeze({
		persistence: report.persistence,
		writtenFields: report.writtenFields,
		catalogRevision: report.catalogRevision,
		policyRevision: report.policyRevision,
		reconciliation: Object.freeze(report.reconciliation.map(projectReconciliationIssue)),
		core:
			summary === undefined
				? Object.freeze({ status: 'unchanged' as const })
				: Object.freeze({
						status: 'committed' as const,
						summary: Object.freeze({
							pluginChanges: Object.freeze({
								added: Object.freeze(
									summary.pluginChanges.added.map((slot) =>
										parsePluginNodeAddress(plugins.nodeAddressOf(slot)),
									),
								),
								replaced: Object.freeze(
									summary.pluginChanges.replaced.map(({ from, to }) =>
										Object.freeze({
											from: parsePluginNodeAddress(plugins.nodeAddressOf(from)),
											to: parsePluginNodeAddress(plugins.nodeAddressOf(to)),
										}),
									),
								),
								removed: Object.freeze(
									summary.pluginChanges.removed.map((slot) =>
										parsePluginNodeAddress(plugins.nodeAddressOf(slot)),
									),
								),
								restarted: Object.freeze(
									summary.pluginChanges.restarted.map((slot) =>
										parsePluginNodeAddress(plugins.nodeAddressOf(slot)),
									),
								),
								availabilityChanged: Object.freeze(
									summary.pluginChanges.availabilityChanged.map((slot) =>
										parsePluginNodeAddress(plugins.nodeAddressOf(slot)),
									),
								),
							}),
							runtimeUpdate: Object.freeze(
								summary.runtimeUpdate.reason === undefined
									? {}
									: { reason: summary.runtimeUpdate.reason },
							),
							lifecycleReport: Object.freeze({
								ok: summary.lifecycleReport.ok,
								issues: Object.freeze(
									summary.lifecycleReport.issues.map((issue): PluginApplyLifecycleIssue =>
										Object.freeze({
											plugin: parsePluginNodeAddress(plugins.nodeAddressOf(issue.plugin)),
											phase: issue.phase,
											kind: issue.kind,
											message: issue.message,
											...(issue.error ? { error: projectLifecycleError(issue.error) } : {}),
											...(issue.blockedBy
												? {
														blockedBy: parsePluginNodeAddress(
															plugins.nodeAddressOf(issue.blockedBy),
														),
													}
												: {}),
										}),
									),
								),
							}),
						}),
					}),
	})
}

function projectLifecycleError(
	error: CommitSummary['lifecycleReport']['issues'][number]['error'] & {},
): PluginApplyLifecycleErrorInfo {
	return Object.freeze({
		name: error.name,
		message: error.message,
		...(error.stack === undefined ? {} : { stack: error.stack }),
		...(error.cause === undefined ? {} : { cause: error.cause }),
		...(error.attachment && {
			attachment: Object.freeze({
				target: parsePluginDefinitionAddress(error.attachment.target),
				site: error.attachment.site,
			}),
		}),
		...(error.partPath === undefined ? {} : { partPath: Object.freeze([...error.partPath]) }),
	})
}

function projectReconciliationIssue(issue: PluginReconciliationIssue): PluginReconciliationIssue {
	switch (issue.kind) {
		case 'consumer_unavailable':
			return Object.freeze({
				kind: issue.kind,
				consumer: parsePluginNodeAddress(issue.consumer),
				message: issue.message,
			})
		case 'requirement_removed':
			return Object.freeze({
				kind: issue.kind,
				binding: issue.binding,
				consumer: parsePluginNodeAddress(issue.consumer),
				token: parsePluginDefinitionAddress(issue.token),
				provider: parsePluginNodeAddress(issue.provider),
				message: issue.message,
			})
		case 'provider_unavailable':
		case 'provider_incompatible':
		case 'explicit_binding_invalid':
			return Object.freeze({
				kind: issue.kind,
				binding: issue.binding,
				...(issue.consumer === undefined
					? {}
					: { consumer: parsePluginNodeAddress(issue.consumer) }),
				token: parsePluginDefinitionAddress(issue.token),
				provider: parsePluginNodeAddress(issue.provider),
				message: issue.message,
			})
		case 'fork_not_allowed':
			return Object.freeze({
				kind: issue.kind,
				node: parsePluginNodeAddress(issue.node),
				message: issue.message,
			})
		case 'fork_default_forbidden':
		case 'provider_default_requires_abstract':
			return Object.freeze({
				kind: issue.kind,
				token: parsePluginDefinitionAddress(issue.token),
				provider: parsePluginNodeAddress(issue.provider),
				message: issue.message,
			})
		case 'missing_required_provider':
			return Object.freeze({
				kind: issue.kind,
				consumer: parsePluginNodeAddress(issue.consumer),
				token: parsePluginDefinitionAddress(issue.token),
				message: issue.message,
			})
	}
}
