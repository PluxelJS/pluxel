import type { Context, RootContext } from '@pluxel/core'
import {
	installOwnerViewService,
	type CorePluginLifecycleHooks,
	type ServiceInstallation,
} from '@pluxel/core/host'
import {
	Commands,
	createCommandsView,
	type CommandInvocationEvent,
	type InvocationObserver,
} from './pluxel/service'
import { CommandDirectory, CommandSearchPrebuild } from './pluxel/directory'
import type { CommandTokenizer } from './internal/search'

export { Result, type AnyTaggedError } from 'better-result'
export { resolveText } from './compile'
export {
	Commands,
	type CommandInvocationEvent,
	type StaticCommandPublication,
} from './pluxel/service'
export {
	defineCommandSpec,
	describeCommand,
	presentCommand,
	definePluginCommands,
	type AnyCommandDef,
	type AnyCommandSpec,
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
export type {
	CommandAnnotations,
	CommandEffect,
	CommandPresentation,
	PublishedCommandAnnotations,
	PublishedCommandDescriptor,
	Text,
} from './types'
export { defineCallContext, type CallContextKey, type CallContextEntry } from '@pluxel/core'
export type { HostCommandCallOptions, HostCommandContext } from './pluxel/context'
export { precompileManifestSearch, type PrecompileManifestSearchOptions } from './adapters/catalog'
export {
	CommandSearchCorpusPrebuild,
	CommandSearchPrebuild,
	extractCommandSearchCorpus,
	precompilePluginCommandsSearch,
	type ExtractCommandSearchCorpusOptions,
	type PrecompilePluginCommandsSearchOptions,
} from './pluxel/directory'
export {
	compileCommandSearchCorpus,
	mergeCommandSearchCorpora,
	type CommandSearchCorpus,
	type CommandSearchCorpusEntry,
	type CommandSearchCorpusLocaleText,
	type CommandTokenizer,
	type CompileCommandSearchCorpusOptions,
	type PrecompiledCommandSearch,
	type PrecompiledDocRecord,
} from './internal/search'
export type {
	CommandAddress,
	CommandPublication,
	CommandTarget,
	HostCommandDescriptor,
	HostCommandSearchOptions,
	HostCommandSearchResult,
	HostCommandTopMatch,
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
	/**
	 * Optional runtime word segmenter (e.g. `@node-rs/jieba` on Node).
	 * On fixed-catalog Hosts with `CommandSearchPrebuild` attached, search hydrates directly from the prebuilt artifact.
	 */
	readonly tokenizer?: CommandTokenizer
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

const commandsOptionKeys = new Set(['onInvoke', 'tokenizer'])

function readCommandsOptions(options: CommandsOptions | undefined): {
	readonly onInvoke?: CommandsOptions['onInvoke']
	readonly tokenizer?: CommandTokenizer
} {
	if (options === undefined) return {}
	if (
		!options ||
		typeof options !== 'object' ||
		Array.isArray(options) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(options))
	) {
		throw new TypeError('commands() options must be a plain object')
	}
	for (const key of Reflect.ownKeys(options)) {
		if (typeof key !== 'string' || !commandsOptionKeys.has(key)) {
			throw new TypeError(`Unknown commands() option: ${String(key)}`)
		}
		const descriptor = Object.getOwnPropertyDescriptor(options, key)!
		if (!descriptor.enumerable || !('value' in descriptor)) {
			throw new TypeError(`commands() option ${key} must be an enumerable data property`)
		}
	}
	const { onInvoke, tokenizer } = options
	if (onInvoke !== undefined && typeof onInvoke !== 'function') {
		throw new TypeError('Expected a command invocation observer')
	}
	if (tokenizer !== undefined && typeof tokenizer !== 'function') {
		throw new TypeError('Expected commands() tokenizer to be a function')
	}
	return {
		...(onInvoke ? { onInvoke } : {}),
		...(tokenizer ? { tokenizer } : {}),
	}
}

/** Install one definition-scoped catalog published by the Core lifecycle transaction. */
export function commands(options?: CommandsOptions): Readonly<{
	name: 'Commands'
	provides: readonly ServiceInstallation[]
	lifecycle(root: RootContext): CorePluginLifecycleHooks
}> {
	const directories = new WeakMap<RootContext, CommandDirectory>()
	const { onInvoke, tokenizer } = readCommandsOptions(options)
	const observe = onInvoke && createInvocationObserver(onInvoke)
	function directoryFor(root: RootContext): CommandDirectory {
		let directory = directories.get(root)
		if (!directory) {
			const precompiled = root.prebuild(CommandSearchPrebuild)
			directories.set(
				root,
				(directory = new CommandDirectory(
					(error) => {
						root.logger.error('Command directory subscriber failed', { error })
					},
					{
						catalog: root.runtime.catalog,
						...(precompiled ? { precompiled } : {}),
						...(tokenizer ? { tokenizer } : {}),
					},
				)),
			)
		}
		return directory
	}
	return Object.freeze({
		name: 'Commands',
		provides: Object.freeze([
			installOwnerViewService(Commands, {
				createRoot: directoryFor,
				createView: (directory, owner) => createCommandsView(owner, directory, observe),
			}),
		]),
		lifecycle: (root: RootContext): CorePluginLifecycleHooks => directoryFor(root).lifecycle,
	})
}
