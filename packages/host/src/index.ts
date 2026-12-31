import { readFile } from 'node:fs/promises'
import { snapshotCoreFacilitiesConfig } from '@pluxel/core/host'
import { createHostFromOptions, type HostOptions, type PluginHost } from './host'

/** Prepare a Node Host with ZenFS. Plugin generations start through host.start(). */
export function createHost(options: HostOptions): Promise<PluginHost> {
	return createHostFromOptions(options, snapshotCoreFacilitiesConfig, readFile)
}

export * from './shared-exports'

export type { HostOptions, HostApplication } from './host'
export type { PluginSource } from './sources'

export {
	defineHostApplication,
	type HostApplicationFactory,
	type StartHostOptions,
	type RunHostApplicationOptions,
	startHost,
	runHostApplication,
	type HostStartupContext,
	type HostStartupInput,
} from './node-application'

export type {
	DeploymentReloadFailure,
	DeploymentReloadSnapshot,
	PluginApplyReportSnapshot,
	PluginApplyCommitSummary,
	PluginApplyLifecycleIssue,
	PluginApplyLifecycleErrorInfo,
} from './apply-report'

export {
	fromFile,
	plugin,
	type FileInputFormat,
	type FileOptions,
	type FileTextOptions,
	type FileStructuredOptions,
	type FileValueRef,
	type HostPluginNodeOptionsFor,
} from './bindings'
