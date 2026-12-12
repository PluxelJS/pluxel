import { DEFAULT_MAX_DEPTH, RpcTarget } from 'capnweb'
import {
	commandApiMembers,
	executeCommandApi,
	type CommandApi,
	type CommandApiDefinition,
	type CommandApiDirectory,
	type CommandApiTree,
} from '../static-api'
import type { ReadonlyWire, CommandWire } from '../types'
import { isCommandResult } from '../internal/result'
import { assertJsonValue } from '../internal/json'
import { abortSignalFailure, isSignalError, linkAbortSignals } from '../internal/signal'
import {
	CommandNotFoundError,
	InternalCommandError,
	OutputEncodingError,
	PublicationGoneError,
	type CommandFailure,
} from '../failures'
import { assertDataField } from './rpc-schema'
import { rejected, type CommandDomainFailure } from './failure'
import { createCommandManifest, manifestFromHashedEntries, type CommandManifest } from './manifest'

export const commandDigestHeader = 'X-Pluxel-Command-Digest'

const wireChecks = {
	maxDepth: DEFAULT_MAX_DEPTH,
	onKey: (key: string) => assertDataField(key, 'output', true),
}

type RpcCommands<Tree extends CommandApiTree> = RpcTarget & {
	readonly [Key in keyof Tree & string]: Tree[Key] extends CommandApiDefinition
		? (
				input: CommandWire<Tree[Key]['input']>,
			) => Promise<ReadonlyWire<CommandWire<Tree[Key]['output']>>>
		: Tree[Key] extends CommandApiTree
			? RpcCommands<Tree[Key]> & Disposable
			: never
}

export type CapnwebCommandApi<Api extends CommandApi> =
	Api extends CommandApi<infer Tree> ? RpcCommands<Tree> : never

type CommandErrors<Tree extends CommandApiTree> = {
	readonly [Key in keyof Tree & string]: Tree[Key] extends CommandApiDefinition
		? CommandDomainFailure<Tree[Key]>
		: Tree[Key] extends CommandApiTree
			? CommandErrors<Tree[Key]>
			: never
}

/** Declared domain failures indexed by public command path. */
export type CapnwebCommandErrors<Api extends CommandApi> =
	Api extends CommandApi<infer Tree> ? CommandErrors<Tree> : never

export type CommandEndpointMember = {
	readonly path: readonly string[]
}

export type CommandSessionOptions<ContextEntry = unknown> = {
	readonly context?: readonly ContextEntry[]
	readonly signal?: AbortSignal
	/**
	 * Filters visible endpoint members for this session.
	 * Must be deterministic for the lifetime of the session because the visible manifest
	 * digest is computed once per session when `expectedDigest` is checked.
	 */
	readonly allow?: (member: CommandEndpointMember) => boolean
	/** Digest of the manifest visible to this session. */
	readonly expectedDigest?: string
	readonly onError?: (error: unknown) => void
}

export type CommandEndpointOptions<Discovery extends boolean = false> = {
	readonly discovery?: Discovery
}

type DiscoveryApi = { describeCommands(): Promise<CommandManifest> }

export type CommandEndpoint<Api extends CommandApi, Discovery extends boolean = false> = {
	readonly manifest: CommandManifest
	openSession<ContextEntry>(
		directory: CommandApiDirectory<ContextEntry>,
		options?: CommandSessionOptions<NoInfer<ContextEntry>>,
	): CapnwebCommandApi<Api> & (Discovery extends true ? DiscoveryApi : {}) & Disposable
}

function unavailable(): Error {
	return rejected(new CommandNotFoundError({ message: 'Command is unavailable' }))
}

class Session<ContextEntry> {
	readonly #controller = new AbortController()
	readonly #linked
	readonly signal
	#visibleDigest?: Promise<string>

	constructor(
		private readonly directory: CommandApiDirectory<ContextEntry>,
		private readonly manifest: CommandManifest,
		private readonly options: CommandSessionOptions<ContextEntry>,
	) {
		this.#linked = linkAbortSignals(this.#controller.signal, options.signal)
		this.signal = this.#linked.signal!
	}

	[Symbol.dispose]() {
		this.#controller.abort()
		this.#linked.dispose()
	}

	fault(
		error: unknown,
		failure: CommandFailure = new InternalCommandError({ message: 'Command failed' }),
	) {
		try {
			this.options.onError?.(error)
		} catch {
			// The diagnostic hook cannot change the public failure.
		}
		return rejected(failure)
	}

	assertOpen(signal: AbortSignal = this.signal) {
		if (signal.aborted) throw rejected(abortSignalFailure(signal))
	}

	allows(member: CommandEndpointMember): boolean {
		try {
			const { allow } = this.options
			return allow === undefined || allow(member) === true
		} catch (error) {
			throw this.fault(error)
		}
	}

	discover(): Promise<CommandManifest> {
		this.assertOpen()
		if (!this.options.allow) return Promise.resolve(this.manifest)
		const visible = this.manifest.commands.filter(({ path }) => this.allows({ path }))
		if (visible.length === this.manifest.commands.length) return Promise.resolve(this.manifest)
		return manifestFromHashedEntries(visible)
	}

	async invoke(
		member: CommandEndpointMember,
		command: CommandApiDefinition,
		input: unknown,
		signal: AbortSignal,
	) {
		this.assertOpen(signal)
		if (!this.allows(member)) throw unavailable()
		const { expectedDigest, allow, context } = this.options
		if (expectedDigest !== undefined) {
			const visibleDigest = allow
				? await (this.#visibleDigest ??= this.discover()
						.then(({ digest }) => digest)
						.catch((error) => {
							this.#visibleDigest = undefined
							throw error
						}))
				: this.manifest.digest
			this.assertOpen(signal)
			if (allow && !this.allows(member)) throw unavailable()
			if (visibleDigest !== expectedDigest)
				throw rejected(
					new PublicationGoneError({
						message: 'Command contract digest does not match this deployment',
						expectedDigest: visibleDigest,
					}),
				)
		}

		let result
		try {
			result = await this.directory[executeCommandApi](
				command,
				input,
				context === undefined ? { signal } : { signal, context },
			)
			if (!isCommandResult(result)) throw new TypeError('Command returned an invalid Result')
		} catch (error) {
			if (isSignalError(signal, error)) throw rejected(abortSignalFailure(signal))
			throw this.fault(error)
		}
		if (result.isErr()) {
			let error: Error
			try {
				error = rejected(result.error)
			} catch (cause) {
				throw this.fault(
					cause,
					new OutputEncodingError({
						message: 'Command failure cannot be delivered over Cap’n Web',
					}),
				)
			}
			throw error
		}
		try {
			assertJsonValue(result.value, wireChecks)
		} catch (cause) {
			throw this.fault(
				cause,
				new OutputEncodingError({ message: 'Command output cannot be delivered over Cap’n Web' }),
			)
		}
		return result.value
	}
}

/** Compile the static contract once and open a disposable target per authenticated session. */
export async function createCommandEndpoint<
	Api extends CommandApi,
	const Discovery extends boolean = false,
>(api: Api, options?: CommandEndpointOptions<Discovery>): Promise<CommandEndpoint<Api, Discovery>> {
	const discover = options?.discovery === true
	const manifest = await createCommandManifest(api)
	type TargetState = { readonly session: Session<unknown>; readonly signal: AbortSignal }
	const targets = new WeakMap<RpcTarget, TargetState>()
	class Root extends RpcTarget {
		constructor(session: Session<unknown>) {
			super()
			targets.set(this, { session, signal: session.signal })
		}
		[Symbol.dispose]() {
			targets.get(this)!.session[Symbol.dispose]()
		}
	}
	class DiscoveryRoot extends Root {
		describeCommands() {
			return targets.get(this)!.session.discover()
		}
	}

	function installMembers(
		prototype: RpcTarget,
		members: CommandApi[typeof commandApiMembers],
		depth: number,
	): void {
		for (const [key, children] of Map.groupBy(members, ({ path }) => path[depth]!)) {
			const { path, command } = children[0]!
			if (path.length === depth + 1) {
				const member = Object.freeze({ path })
				Object.defineProperty(prototype, key, {
					value(this: RpcTarget, input: unknown) {
						const { session, signal } = targets.get(this)!
						return session.invoke(member, command, input, signal)
					},
				})
				continue
			}

			class Group extends RpcTarget {
				readonly #controller = new AbortController()

				constructor({ session, signal }: TargetState) {
					super()
					session.assertOpen(signal)
					targets.set(this, {
						session,
						signal: AbortSignal.any([signal, this.#controller.signal]),
					})
				}
				[Symbol.dispose]() {
					this.#controller.abort()
				}
			}
			installMembers(Group.prototype, children, depth + 1)
			Object.defineProperty(prototype, key, {
				get(this: RpcTarget) {
					return new Group(targets.get(this)!)
				},
			})
		}
	}
	installMembers(Root.prototype, api[commandApiMembers], 0)
	return Object.freeze({
		manifest,
		openSession<ContextEntry>(
			directory: CommandApiDirectory<ContextEntry>,
			sessionOptions: CommandSessionOptions<NoInfer<ContextEntry>> = {},
		) {
			const session = new Session(directory, manifest, { ...sessionOptions })
			const target = discover ? new DiscoveryRoot(session) : new Root(session)
			return target as unknown as ReturnType<CommandEndpoint<Api, Discovery>['openSession']>
		},
	})
}
