import type { Result } from 'better-result'
import type { CommandCatalog } from '../adapters/catalog'
import type { CommandManifest } from '../adapters/manifest'
import type { CommandApi } from './command-api'
import type { CommandPublicFailure } from './result'

export type CommandGatewayCallOptions<ContextEntry = unknown> = {
	readonly context?: readonly ContextEntry[]
	readonly signal?: AbortSignal
	/** Digest of the manifest expected by the caller. */
	readonly expectedDigest?: string
	readonly onError?: (error: unknown) => void
}

/** Transport-agnostic public command surface shared by Cap’n Web, MCP, HTTP and in-process executors. */
export interface CommandGateway<
	Api extends CommandApi = CommandApi,
	HasCatalog extends boolean = boolean,
	Directory = unknown,
	ContextEntry = unknown,
> {
	readonly manifest: CommandManifest
	readonly catalog: HasCatalog extends true ? CommandCatalog : undefined
	invoke(
		directory: Directory,
		path: string,
		input: unknown,
		options?: CommandGatewayCallOptions<NoInfer<ContextEntry>>,
	): Promise<Result<unknown, CommandPublicFailure>>
	/** @internal Carries the static API type for client inference without runtime cost. */
	readonly [gatewayApiBrand]?: Api
}

declare const gatewayApiBrand: unique symbol
