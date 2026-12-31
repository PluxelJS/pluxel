import type { Commands } from '@pluxel/commands/pluxel'
import type { PluginTestConfigInput, PluginTestTarget } from '@pluxel/core/internal/test'
import type { HostOperationOptions, HostPluginConfigResult } from '@pluxel/host'

export type ServiceConfigTestPatch<TTarget extends PluginTestTarget = PluginTestTarget> = [
	PluginTestConfigInput<TTarget>,
] extends [never]
	? never
	: Readonly<{
			set?: PluginTestConfigInput<TTarget>
			remove?: readonly (readonly string[])[]
		}>

export interface ServiceConfigTestDriver<TTargetBase extends PluginTestTarget = PluginTestTarget> {
	/**
	 * Applies an atomic set/remove change through the production persistence and running-generation
	 * notification path. Fixture bootstrap config belongs on `host.start()` instead.
	 */
	patch<TTarget extends TTargetBase>(
		target: TTarget,
		patch: ServiceConfigTestPatch<TTarget>,
		options?: HostOperationOptions,
	): Promise<HostPluginConfigResult>
}

export interface ServiceHttpTestDriver {
	/** Logical in-process origin. It is not backed by a listening socket. */
	readonly origin: 'http://local.test'
	/** Dispatches through the production immutable Host HTTP directory. */
	fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>
}

export type ServiceCommandsTestDriver = Pick<
	Commands,
	'execute' | 'capture' | 'snapshot' | 'search' | 'present'
>
