import type { RootContext } from '@pluxel/core'
import {
	installOwnerViewService,
	type CorePluginLifecycleHooks,
	type ServiceInstallation,
} from '@pluxel/core/host'
import { Commands, type CommandInvocationEvent } from './pluxel/service'
import { CommandDirectory } from './pluxel/directory'

export {
	Commands,
	type CommandInvocationEvent,
	type StaticCommandPublication,
} from './pluxel/service'
export {
	defineCommandSpec,
	describeCommand,
	definePluginCommands,
	type CommandDef,
	type CommandGroup,
	type CommandSpec,
} from './pluxel/definition'
export { defineCommandApi } from './pluxel/api'
export {
	createCommandGateway,
	type CommandGatewayOptions,
	type HostCommandGateway,
} from './pluxel/gateway'
export type { CommandApi } from './internal/command-api'
export type { CommandGateway, CommandGatewayCallOptions } from './internal/gateway'
export type {
	CommandCatalog,
	CommandCatalogDeclarationsOptions,
	CommandCatalogDeclarationsResult,
	CommandCatalogGetItem,
	CommandCatalogGetOptions,
	CommandCatalogOptions,
	CommandCatalogSearchItem,
	CommandCatalogSearchOptions,
	CommandCatalogSearchResult,
} from './adapters/catalog'
export type {
	CommandManifest,
	CommandManifestEntry,
	CommandManifestMember,
} from './adapters/manifest'
export type { PublishedCommandDescriptor } from './types'
export { defineCallContext, type CallContextKey, type CallContextEntry } from '@pluxel/core'
export type { HostCommandCallOptions, HostCommandContext } from './pluxel/context'
export type {
	CommandAddress,
	CommandPublication,
	HostCommandDescriptor,
	CommandCatalogSnapshot,
} from './pluxel/directory'
export {
	AbortedError,
	ArgumentSyntaxError,
	CommandConfigError,
	CommandNotFoundError,
	CommandRejectedError,
	ContextRequiredError,
	DependencyError,
	ForbiddenError,
	InputValidationError,
	InternalCommandError,
	OutputEncodingError,
	PublicationGoneError,
	TimeoutError,
	type ArgumentSyntaxDetails,
	type ArgumentSyntaxReason,
	type CommandConfigErrorDetails,
	type CommandFailure,
} from './failures'

export interface CommandsOptions {
	readonly onInvoke?: (event: CommandInvocationEvent) => void | Promise<void>
}

/** Install one definition-scoped catalog published by the Core lifecycle transaction. */
export function commands(options?: CommandsOptions): Readonly<{
	name: 'Commands'
	provides: readonly ServiceInstallation[]
	lifecycle(root: RootContext): CorePluginLifecycleHooks
}> {
	const directories = new WeakMap<RootContext, CommandDirectory>()
	const onInvoke = options?.onInvoke
	if (onInvoke !== undefined && typeof onInvoke !== 'function')
		throw new TypeError('Expected a command invocation observer')
	function directoryFor(root: RootContext): CommandDirectory {
		let directory = directories.get(root)
		if (!directory)
			directories.set(
				root,
				(directory = new CommandDirectory((error) => {
					root.logger.error('Command directory subscriber failed', { error })
				})),
			)
		return directory
	}
	return Object.freeze({
		name: 'Commands',
		provides: Object.freeze([
			installOwnerViewService(Commands, {
				createRoot: directoryFor,
				createView: (directory, owner) =>
					new Commands(
						owner,
						directory,
						onInvoke &&
							((event) => {
								function report(error: unknown) {
									try {
										owner.logger.error('Command invocation observer failed', { error })
									} catch {
										/* Observer cleanup cannot affect the call. */
									}
								}
								try {
									void Promise.resolve(onInvoke(event)).catch(report)
								} catch (error) {
									report(error)
								}
							}),
					),
			}),
		]),
		lifecycle: (root: RootContext): CorePluginLifecycleHooks => directoryFor(root).lifecycle,
	})
}
