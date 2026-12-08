import type { RootContext } from '@pluxel/core'
import { installOwnerViewService } from '@pluxel/core/host'
import { defineHostService, type HostService } from '@pluxel/host'
import { Commands } from './commands/token'
import { CommandsService, type CommandInvocationEvent } from './commands/service'
import { CommandDirectory } from './commands/directory'

export { Commands } from './commands/token'
export { defineCommands, type CommandDef, type CommandGroup } from './commands/definition'
export {
	selectCommandExports,
	type CommandExportRule,
	type StaticCommandExportRule,
} from './commands/exports'
export {
	defineCommandContext,
	type CommandContextEntry,
	type CommandContextKey,
	type HostCommandCall,
	type HostCommandContext,
} from './commands/context'
export type {
	CommandsService,
	CommandInvocationEvent,
	HostCommandRegistration,
	HostCommandRegistrations,
} from './commands/service'
export type {
	CommandTarget,
	HostCommandDescriptor,
	CommandCatalogSnapshot,
} from './commands/directory'

/** Install one node-scoped catalog published by the Host's Core lifecycle transaction. */
export function commands(options?: {
	readonly onInvoke?: (event: CommandInvocationEvent) => void | Promise<void>
}): HostService {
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
	return defineHostService({
		name: 'Commands',
		provides: [
			installOwnerViewService(Commands, {
				createRoot: directoryFor,
				createView: (directory, owner) =>
					new CommandsService(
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
		],
		lifecycle: (root) => directoryFor(root).lifecycle,
	})
}
