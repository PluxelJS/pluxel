export {
	commandDigestHeader,
	createCommandClient,
	openCapnwebSession,
	type CapnwebSessionOptions,
	type CommandApiErrors,
	type CommandApiPaths,
	type CommandCatalogRpc,
	type CommandClient,
	type CommandGatewayCatalogRpc,
	type CommandGatewayRpc,
	type CommandPathMap,
	type CommandPathSpec,
} from './adapters/capnweb'
export {
	readCommandFailure,
	sanitizeCommandRpcError,
	type CommandRejectionData,
	type CommandRejectionFailure,
	type GenericCommandRejection,
} from './adapters/failure'
export {
	createRemoteCommandCli,
	discoverCommandManifest,
	type CommandConnection,
	type CommandShortcut,
	type RemoteCommandCli,
	type RemoteCommandCliOptions,
} from './adapters/remote-cli'
export type { CommandPublicFailure } from './internal/result'
export type { CommandApi } from './internal/command-api'
export type { CommandGateway, CommandGatewayCallOptions } from './internal/gateway'
