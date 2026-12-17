import { RpcTarget, type RpcStub } from 'capnweb'
import type { CommandApi, CommandApiDefinition, CommandApiTree } from '../internal/command-api'
import type { CommandGateway, CommandGatewayCallOptions } from '../internal/gateway'
import { abortSignalFailure, isSignalError, linkAbortSignals } from '../internal/signal'
import type { CommandWire, ReadonlyWire } from '../types'
import {
	CatalogQueryError,
	type CommandCatalog,
	type CommandCatalogDeclarationsOptions,
	type CommandCatalogDeclarationsResult,
	type CommandCatalogGetItem,
	type CommandCatalogGetOptions,
	type CommandCatalogSearchOptions,
	type CommandCatalogSearchResult,
} from './catalog'
import { rejected, wireError, type CommandRejectionFailure } from './failure'
import type { CommandManifest } from './manifest'
import { CommandConfigError, InternalCommandError } from '../failures'
import { isCommandFailureData } from '../internal/result'

export const commandDigestHeader = 'X-Pluxel-Command-Digest'

type JoinPath<Prefix extends string, Key extends string> = Prefix extends ''
	? Key
	: `${Prefix}.${Key}`

type UnionToIntersection<U> = (U extends unknown ? (arg: U) => void : never) extends (
	arg: infer I,
) => void
	? I
	: never

type Simplify<T> = { readonly [K in keyof T]: T[K] } & {}

type FlattenPaths<Tree extends CommandApiTree, Prefix extends string = ''> = Simplify<
	UnionToIntersection<
		{
			[Key in keyof Tree & string]: Tree[Key] extends CommandApiDefinition
				? {
						readonly [P in JoinPath<Prefix, Key>]: {
							readonly input: CommandWire<Tree[Key]['input']>
							readonly output: ReadonlyWire<CommandWire<Tree[Key]['output']>>
						}
					}
				: Tree[Key] extends CommandApiTree
					? FlattenPaths<Tree[Key], JoinPath<Prefix, Key>>
					: never
		}[keyof Tree & string]
	>
>

type FlattenErrors<Tree extends CommandApiTree, Prefix extends string = ''> = Simplify<
	UnionToIntersection<
		{
			[Key in keyof Tree & string]: Tree[Key] extends CommandApiDefinition
				? {
						readonly [P in JoinPath<Prefix, Key>]: CommandRejectionFailure<Tree[Key]> & {
							readonly path: P
						}
					}
				: Tree[Key] extends CommandApiTree
					? FlattenErrors<Tree[Key], JoinPath<Prefix, Key>>
					: never
		}[keyof Tree & string]
	>
>

export type CommandPathSpec = {
	readonly input: unknown
	readonly output: unknown
	readonly errorReasons?: string
}

export type CommandPathMap = Readonly<Record<string, CommandPathSpec>>

/** Flat dotted-path input/output map derived directly from a static CommandApi via TypeBox. */
export type CommandApiPaths<Api extends CommandApi> =
	Api extends CommandApi<infer Tree> ? FlattenPaths<Tree> : never

/** Declared CommandRejectedError projections indexed by canonical dotted path. */
export type CommandApiErrors<Api extends CommandApi> =
	Api extends CommandApi<infer Tree> ? FlattenErrors<Tree> : never

type RpcInput<I> = Parameters<RpcStub<RpcTarget & { call(input: I): void }>['call']>[0]
type RpcOutput<O> = ReturnType<RpcStub<RpcTarget & { call(): O }>['call']>

export type CommandCatalogRpc = RpcTarget & CommandCatalog

export interface CommandGatewayRpc extends RpcTarget {
	invoke(path: string, input: unknown): Promise<unknown>
}

export interface CommandGatewayCatalogRpc extends CommandGatewayRpc {
	readonly catalog: CommandCatalogRpc
}

/** Zero-runtime-overhead typed client view over a Cap’n Web RpcStub to a CommandGateway session. */
export type CommandClient<
	Paths extends CommandPathMap = CommandPathMap,
	HasCatalog extends boolean = false,
> = Disposable & {
	invoke<Path extends keyof Paths & string>(
		path: Path,
		input: RpcInput<Paths[Path]['input']>,
	): RpcOutput<Paths[Path]['output']>
	dup(): CommandClient<Paths, HasCatalog>
	onRpcBroken(callback: (error: unknown) => void): void
} & (HasCatalog extends true ? { readonly catalog: RpcStub<CommandCatalogRpc> } : {})

type ClientPaths<Contract extends CommandApi | CommandPathMap> = Contract extends CommandApi
	? CommandApiPaths<Contract>
	: Extract<Contract, CommandPathMap>

// Keep the base stub as the contextual type for unannotated transport factories.
// A separately declared catalog property selects the richer overload.
type CatalogStub = RpcStub<CommandGatewayRpc> & Pick<RpcStub<CommandGatewayCatalogRpc>, 'catalog'>

/** Return the original stub. Only a session typed with catalog exposes it on the client. */
export function createCommandClient<Contract extends CommandApi | CommandPathMap>(
	stub: CatalogStub,
): CommandClient<ClientPaths<Contract>, true>
export function createCommandClient<Contract extends CommandApi | CommandPathMap>(
	stub: RpcStub<CommandGatewayRpc>,
): CommandClient<ClientPaths<Contract>>
export function createCommandClient(stub: RpcStub<CommandGatewayRpc>): unknown {
	return stub
}

export type CapnwebSessionOptions<
	HasCatalog extends boolean = boolean,
	ContextEntry = unknown,
> = CommandGatewayCallOptions<ContextEntry> & {
	/**
	 * Mount `catalog` on this session's RPC root.
	 * Defaults to `true` when the gateway was compiled with `catalog`, otherwise `false`.
	 * Pass `false` to omit discovery. This leaves all API paths callable.
	 */
	readonly catalog?: HasCatalog extends true ? boolean : false
}

const sessionOptionKeys = new Set(['context', 'signal', 'expectedDigest', 'onError', 'catalog'])

class CatalogTarget extends RpcTarget implements CommandCatalogRpc {
	readonly #catalog: CommandCatalog
	readonly #assertOpen: () => void
	readonly #onError?: (error: unknown) => void

	constructor(catalog: CommandCatalog, assertOpen: () => void, onError?: (error: unknown) => void) {
		super()
		this.#catalog = catalog
		this.#assertOpen = assertOpen
		this.#onError = onError
	}

	#run<T>(operation: () => T): T {
		this.#assertOpen()
		try {
			return operation()
		} catch (error) {
			if (isCommandFailureData(error)) throw rejected(error)
			if (error instanceof CatalogQueryError) {
				throw rejected({
					_tag: 'CommandRejectedError',
					reason: 'invalid_catalog_query',
					message: error.message,
				})
			}
			try {
				this.#onError?.(error)
			} catch {
				// Ignore diagnostic hook faults.
			}
			throw rejected(new InternalCommandError({ message: 'Command catalog failed' }))
		}
	}

	search(options?: CommandCatalogSearchOptions): CommandCatalogSearchResult {
		return this.#run(() => this.#catalog.search(options))
	}

	get(options: CommandCatalogGetOptions): readonly CommandCatalogGetItem[] {
		return this.#run(() => this.#catalog.get(options))
	}

	manifest(): CommandManifest {
		return this.#run(() => this.#catalog.manifest())
	}

	declarations(options?: CommandCatalogDeclarationsOptions): CommandCatalogDeclarationsResult {
		return this.#run(() => this.#catalog.declarations(options))
	}
}

const assertSessionOpen = Symbol('assertSessionOpen')

class CapnwebGatewayTarget<Directory, ContextEntry> extends RpcTarget implements CommandGatewayRpc {
	readonly #gateway: CommandGateway<CommandApi, boolean, Directory, ContextEntry>
	readonly #directory: Directory
	readonly #options: CapnwebSessionOptions<boolean, ContextEntry>
	readonly #controller = new AbortController()
	readonly #linked
	readonly #signal: AbortSignal

	constructor(
		gateway: CommandGateway<CommandApi, boolean, Directory, ContextEntry>,
		directory: Directory,
		options: CapnwebSessionOptions<boolean, ContextEntry>,
	) {
		super()
		this.#gateway = gateway
		this.#directory = directory
		this.#options = options
		this.#linked = linkAbortSignals(this.#controller.signal, options.signal)
		this.#signal = this.#linked.signal!
	}

	[assertSessionOpen](): void {
		if (this.#signal.aborted) throw rejected(abortSignalFailure(this.#signal))
	}

	async invoke(path: string, input: unknown): Promise<unknown> {
		this[assertSessionOpen]()
		let result
		try {
			result = await this.#gateway.invoke(this.#directory, path, input, {
				...(this.#options.context === undefined ? {} : { context: this.#options.context }),
				...(this.#options.expectedDigest === undefined
					? {}
					: { expectedDigest: this.#options.expectedDigest }),
				...(this.#options.onError === undefined ? {} : { onError: this.#options.onError }),
				signal: this.#signal,
			})
		} catch (error) {
			if (isSignalError(this.#signal, error)) throw rejected(abortSignalFailure(this.#signal))
			try {
				this.#options.onError?.(error)
			} catch {
				// Ignore diagnostic hook faults.
			}
			throw rejected(new InternalCommandError({ message: 'Command failed' }))
		}
		if (result.isErr()) throw wireError(result.error)
		return result.value
	}

	[Symbol.dispose](): void {
		this.#controller.abort()
		this.#linked.dispose()
	}
}

class CapnwebCatalogGatewayTarget<Directory, ContextEntry>
	extends CapnwebGatewayTarget<Directory, ContextEntry>
	implements CommandGatewayCatalogRpc
{
	readonly #catalog: CommandCatalogRpc

	constructor(
		gateway: CommandGateway<CommandApi, boolean, Directory, ContextEntry>,
		directory: Directory,
		options: CapnwebSessionOptions<boolean, ContextEntry>,
		catalog: CommandCatalog,
	) {
		super(gateway, directory, options)
		this.#catalog = new CatalogTarget(catalog, () => this[assertSessionOpen](), options.onError)
	}

	get catalog(): CommandCatalogRpc {
		return this.#catalog
	}
}

type SessionCatalogEnabled<
	HasCatalog extends boolean,
	SessionCatalog extends boolean | undefined,
> = [HasCatalog] extends [true] ? ([false] extends [SessionCatalog] ? false : true) : false

/**
 * Open one disposable Cap’n Web `RpcTarget` session over a compiled `CommandGateway`.
 * Exposes a single `invoke(path, input)` method and, when enabled, the orthogonal `catalog` target.
 */
export function openCapnwebSession<
	Api extends CommandApi,
	HasCatalog extends boolean,
	Directory,
	ContextEntry,
	const SessionCatalog extends ([HasCatalog] extends [true]
		? boolean | undefined
		: false | undefined) = undefined,
>(
	gateway: CommandGateway<Api, HasCatalog, Directory, ContextEntry>,
	directory: Directory,
	options: Omit<CapnwebSessionOptions<HasCatalog, ContextEntry>, 'catalog'> & {
		readonly catalog?: SessionCatalog
	} = {},
): (SessionCatalogEnabled<HasCatalog, SessionCatalog> extends true
	? CommandGatewayCatalogRpc
	: CommandGatewayRpc) &
	Disposable {
	if (typeof options !== 'object' || options === null || Array.isArray(options)) {
		throw new CommandConfigError({ message: 'Expected openCapnwebSession options to be an object' })
	}
	for (const key of Reflect.ownKeys(options)) {
		if (typeof key !== 'string' || !sessionOptionKeys.has(key)) {
			throw new CommandConfigError({
				message: `Unknown openCapnwebSession option ${String(key)}`,
				details: { field: String(key) },
			})
		}
	}
	if (options.catalog !== undefined && typeof options.catalog !== 'boolean') {
		throw new CommandConfigError({
			message: 'Expected catalog option to be a boolean',
			details: { field: 'catalog' },
		})
	}
	const mountCatalog =
		options.catalog === undefined ? gateway.catalog !== undefined : options.catalog
	if (mountCatalog && !gateway.catalog) {
		throw new CommandConfigError({
			message:
				'Cannot mount catalog on this session because the CommandGateway was compiled without catalog',
			details: { field: 'catalog' },
		})
	}
	const session = { ...options } as CapnwebSessionOptions<boolean, ContextEntry>
	const target = mountCatalog
		? new CapnwebCatalogGatewayTarget(gateway, directory, session, gateway.catalog!)
		: new CapnwebGatewayTarget(gateway, directory, session)
	return target as unknown as (SessionCatalogEnabled<HasCatalog, SessionCatalog> extends true
		? CommandGatewayCatalogRpc
		: CommandGatewayRpc) &
		Disposable
}
