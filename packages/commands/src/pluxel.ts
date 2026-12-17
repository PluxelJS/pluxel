import type { Context, RootContext } from '@pluxel/core'
import {
	installOwnerViewService,
	type CorePluginLifecycleHooks,
	type ServiceInstallation,
} from '@pluxel/core/host'
import { Commands, type CommandInvocationEvent, type InvocationObserver } from './pluxel/service'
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
	/** Observes admitted calls. Delivery does not block command completion. */
	readonly onInvoke?: (event: CommandInvocationEvent) => void | Promise<void>
}

function createInvocationObserver(
	onInvoke: NonNullable<CommandsOptions['onInvoke']>,
): InvocationObserver {
	let lastInvocationId = 0
	async function emit(owner: Context, event: CommandInvocationEvent) {
		try {
			await onInvoke(Object.freeze(event))
		} catch (error) {
			try {
				owner.logger.error('Command invocation observer failed', { error })
			} catch {
				/* Observer diagnostics cannot affect the call. */
			}
		}
	}

	return (owner, invocation) => {
		const invocationId = ++lastInvocationId
		const start = performance.now()
		void emit(owner, { ...invocation, invocationId, phase: 'start' })
		return (outcome) => {
			void emit(owner, {
				...invocation,
				invocationId,
				phase: 'finish',
				durationMs: performance.now() - start,
				outcome,
			})
		}
	}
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
	const observe = onInvoke && createInvocationObserver(onInvoke)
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
				createView: (directory, owner) => new Commands(owner, directory, observe),
			}),
		]),
		lifecycle: (root: RootContext): CorePluginLifecycleHooks => directoryFor(root).lifecycle,
	})
}
