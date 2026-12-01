import type { RootContext } from '@pluxel/core'
import { installOwnerViewService } from '@pluxel/core/host'
import { defineHostService, type HostService } from '@pluxel/host'
import { Commands } from './commands/token'
import { CommandsService } from './commands/service'
import { CommandDirectory } from './commands/directory'

export { Commands } from './commands/token'
export type {
	CommandsService,
	HostCommandCall,
	HostCommandContext,
	HostCommandRegistration,
} from './commands/service'
export type {
	CommandTarget,
	HostCommandDescriptor,
	CommandCatalogSnapshot,
} from './commands/directory'

/** Install one node-scoped catalog published by the Host's Core lifecycle transaction. */
export function commands(): HostService {
	const directories = new WeakMap<RootContext, CommandDirectory>()
	function directoryFor(root: RootContext): CommandDirectory {
		let directory = directories.get(root)
		if (!directory) directories.set(root, (directory = new CommandDirectory()))
		return directory
	}
	return defineHostService({
		name: 'Commands',
		provides: [
			installOwnerViewService(Commands, {
				createRoot: directoryFor,
				createView: (directory, owner) => new CommandsService(owner, directory),
			}),
		],
		lifecycle: (root) => directoryFor(root).lifecycle,
	})
}
