export {
	createCommandTarget,
	readCommandFailure,
	type CapnwebCommandFailure,
} from './adapters/capnweb'
export type { CommandExports, ExportedCommand } from './adapters/export'
export {
	createRemoteCommandCli,
	type CommandManifestEntry,
	type CommandShortcut,
} from './adapters/remote-cli'
