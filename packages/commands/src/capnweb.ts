export {
	commandDigestHeader,
	createCommandEndpoint,
	type CapnwebCommandApi,
	type CapnwebCommandErrors,
	type CommandEndpoint,
	type CommandEndpointMember,
	type CommandEndpointOptions,
	type CommandSessionOptions,
} from './adapters/capnweb'
export {
	readCommandFailure,
	sanitizeCommandRpcError,
	type CapnwebCommandFailure,
	type CommandDomainFailure,
} from './adapters/failure'
export {
	createRemoteCommandCli,
	discoverCommandManifest,
	type CommandConnection,
	type CommandShortcut,
	type RemoteCommandCli,
	type RemoteCommandCliOptions,
} from './adapters/remote-cli'
export type { CommandApi, CommandApiDirectory } from './static-api'
