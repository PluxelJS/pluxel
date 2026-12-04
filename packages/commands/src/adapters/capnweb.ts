import { DEFAULT_MAX_DEPTH, RpcTarget } from 'capnweb'
import {
	assertDataField,
	checkedExports,
	type CommandExports,
	type ExportedCommand,
} from './export'
import {
	commandManifestEntry,
	commandManifestFromEntries,
	manifestFromHashedEntries,
	wireContractFingerprint,
	type CommandManifest,
} from './manifest'
import { assertJsonValue, canonicalJson } from '../internal/json'
import { isCommandFailure, isCommandResult } from '../internal/result'
import {
	isSignalAborted,
	isSignalError,
	linkAbortSignals,
	abortSignalFailure,
} from '../internal/signal'
import type { CommandFailure } from '../types'
import type { Result } from 'better-result'

export type CapnwebCommandFailure = CommandFailure extends infer Failure
	? Failure extends CommandFailure
		? Omit<Failure, 'cause'>
		: never
	: never

export const commandDigestHeader = 'X-Pluxel-Command-Digest'

function assertOutput(value: unknown): void {
	assertJsonValue(value, {
		maxDepth: DEFAULT_MAX_DEPTH,
		onKey: (key) => assertDataField(key, 'output', true),
	})
}

function projectFailure(failure: CommandFailure): CapnwebCommandFailure {
	const { code, message } = failure
	switch (code) {
		case 'INPUT_VALIDATION':
			return {
				code,
				message,
				issues: failure.issues.map(({ path, code: issueCode, message: issueMessage }) => ({
					message: issueMessage,
					...(path ? { path: [...path] } : {}),
					...(issueCode === undefined ? {} : { code: issueCode }),
				})),
			}
		case 'REJECTED':
			if (failure.details !== undefined) assertOutput(failure.details)
			return {
				code,
				message,
				reason: failure.reason,
				...(failure.details === undefined ? {} : { details: failure.details }),
			}
		case 'INTERNAL':
			return { code, message: 'Command failed' }
		case 'DEPENDENCY':
		case 'FORBIDDEN':
		case 'TIMEOUT':
			return {
				code,
				message: code === 'DEPENDENCY' ? 'Command dependency unavailable' : message,
				...(failure.retryable === undefined ? {} : { retryable: failure.retryable }),
			}
		case 'PUBLICATION_GONE':
			return {
				code,
				message,
				...(failure.expectedDigest ? { expectedDigest: failure.expectedDigest } : {}),
			}
		default:
			return { code, message }
	}
}

export function rejected(failure: CommandFailure): Error {
	const projection = projectFailure(failure)
	const error = Object.assign(new Error(projection.message), { commandFailure: projection })
	error.stack = undefined
	return error
}

export function readCommandFailure(error: unknown): CapnwebCommandFailure | undefined {
	if (!error || typeof error !== 'object') return undefined
	try {
		const value = Object.getOwnPropertyDescriptor(error, 'commandFailure')?.value
		if (!isCommandFailure(value)) return undefined
		return projectFailure(value)
	} catch {
		return undefined
	}
}

/** An onSendError hook that preserves public failures and discards other diagnostic data. */
export function sanitizeCommandRpcError(error: unknown): Error {
	const failure = readCommandFailure(error)
	if (failure) return rejected(failure)
	const sanitized = new Error('Command request failed')
	sanitized.stack = undefined
	return sanitized
}

export type CommandSessionOptions<Node> = {
	/** Trusted per-session selection, read again at every admission. */
	readonly current?: () => CommandExports<Node> | undefined
	readonly signal?: AbortSignal
	/** Client digest, if the deployment opts into contract checks for this session. */
	readonly expectedDigest?: string
	readonly onError?: (error: unknown) => void
}

type Execute<Node> = (
	member: ExportedCommand<Node>,
	input: unknown,
	options: { readonly signal: AbortSignal },
) => Promise<Result<unknown, CommandFailure>>

export type CommandExportPublication<Node> = {
	readonly manifest: CommandManifest
	openSession(execute: Execute<Node>, options?: CommandSessionOptions<Node>): RpcTarget & Disposable
}

type Captured<Node> = {
	readonly member: ExportedCommand<Node>
	readonly fingerprint: string
	readonly nodeKey: string
}

function unavailable(): Error {
	return rejected({ code: 'COMMAND_NOT_FOUND', message: 'Command is unavailable' })
}

function stopped(signal: AbortSignal): Error {
	const code = abortSignalFailure(signal)
	return rejected({ code, message: code === 'TIMEOUT' ? 'Command timed out' : 'Command cancelled' })
}

function lookup<Node>(groups: CommandExports<Node> | undefined, group: string, method: string) {
	if (!groups || !Object.hasOwn(groups, group)) return undefined
	const members = groups[group]
	return members && Object.hasOwn(members, method) ? members[method] : undefined
}

/** Compile the publication once. Open a lightweight target for each authenticated request/session. */
export async function compileCommandExports<Node>(
	members: CommandExports<Node>,
	publicationOptions?: { readonly discovery?: boolean },
): Promise<CommandExportPublication<Node>> {
	const initial = checkedExports(members)
	if (publicationOptions?.discovery && Object.hasOwn(initial, 'describeCommands'))
		throw new TypeError('describeCommands is reserved when command discovery is enabled')
	const captured = new Map<string, Map<string, Captured<Node>>>()
	for (const [group, methods] of Object.entries(initial)) {
		const entries = new Map<string, Captured<Node>>()
		for (const [method, member] of Object.entries(methods)) {
			entries.set(method, {
				member,
				fingerprint: wireContractFingerprint(member),
				nodeKey: canonicalJson(member.node),
			})
		}
		if (entries.size > 0) captured.set(group, entries)
	}
	const discoveryEnabled = publicationOptions?.discovery === true
	const manifest = await commandManifestFromEntries(
		[...captured].flatMap(([group, methods]) =>
			[...methods].map(([method, entry]) => commandManifestEntry(group, method, entry.member)),
		),
	)

	class Session {
		readonly controller = new AbortController()
		readonly linked
		readonly signal
		constructor(
			readonly execute: Execute<Node>,
			readonly options: CommandSessionOptions<Node>,
		) {
			this.linked = linkAbortSignals(this.controller.signal, options.signal)
			this.signal = this.linked.signal!
		}
		[Symbol.dispose]() {
			this.controller.abort()
			this.linked.dispose()
		}
		fault(error: unknown) {
			try {
				this.options.onError?.(error)
			} catch {
				// The diagnostic hook cannot change the public failure.
			}
			return rejected({ code: 'INTERNAL', message: 'Command failed' })
		}
		current() {
			try {
				return this.options.current ? this.options.current() : initial
			} catch (error) {
				throw this.fault(error)
			}
		}
		select(
			groups: CommandExports<Node> | undefined,
			group: string,
			method: string,
			fact: Captured<Node>,
		) {
			try {
				const selected = lookup(groups, group, method)
				if (!selected) return { state: 'missing' } as const
				if (
					selected === fact.member ||
					(selected.name === fact.member.name &&
						canonicalJson(selected.node) === fact.nodeKey &&
						wireContractFingerprint(selected) === fact.fingerprint)
				)
					return { state: 'available', selected } as const
				return { state: 'changed' } as const
			} catch (error) {
				throw this.fault(error)
			}
		}
		admit(
			groups: CommandExports<Node> | undefined,
			group: string,
			method: string,
			fact: Captured<Node>,
		) {
			const match = this.select(groups, group, method, fact)
			if (match.state === 'missing') throw unavailable()
			if (match.state === 'changed')
				throw rejected({ code: 'PUBLICATION_GONE', message: 'Command publication changed' })
			return match.selected
		}
		discover(groups: CommandExports<Node> | undefined): Promise<CommandManifest> {
			if (isSignalAborted(this.signal)) throw stopped(this.signal)
			if (groups === initial) return Promise.resolve(manifest)
			return manifestFromHashedEntries(
				manifest.commands.filter(
					({ group, method }) =>
						this.select(groups, group, method, captured.get(group)!.get(method)!).state ===
						'available',
				),
			)
		}
		async invoke(
			group: string,
			method: string,
			fact: Captured<Node>,
			input: unknown,
			signal: AbortSignal,
		) {
			if (isSignalAborted(signal)) throw stopped(signal)
			const groups = this.current()
			let selected = this.admit(groups, group, method, fact)
			if (this.options.expectedDigest !== undefined) {
				const { digest } = await this.discover(groups)
				if (digest !== this.options.expectedDigest)
					throw rejected({
						code: 'PUBLICATION_GONE',
						message: 'Command contract digest does not match this deployment',
						expectedDigest: digest,
					})
				if (isSignalAborted(signal)) throw stopped(signal)
				selected = this.admit(this.current(), group, method, fact)
			}
			let result
			try {
				result = await this.execute(selected, input, { signal })
				if (!isCommandResult(result)) throw new TypeError('Command returned an invalid Result')
			} catch (error) {
				if (isSignalError(signal, error)) throw stopped(signal)
				throw this.fault(error)
			}
			if (result.isErr()) {
				let error: Error
				try {
					error = rejected(result.error)
				} catch (cause) {
					throw this.fault(cause)
				}
				throw error
			}
			try {
				assertOutput(result.value)
			} catch (cause) {
				try {
					this.options.onError?.(cause)
				} catch {
					/* Diagnostics cannot affect the call. */
				}
				throw rejected({
					code: 'OUTPUT_ENCODING',
					message: 'Command output cannot be delivered over Cap’n Web',
				})
			}
			return result.value
		}
	}

	const states = new WeakMap<RpcTarget, Session>()
	class Root extends RpcTarget {
		constructor(session: Session) {
			super()
			states.set(this, session)
		}
		[Symbol.dispose]() {
			states.get(this)![Symbol.dispose]()
		}
	}
	class DiscoveryRoot extends Root {
		describeCommands() {
			const session = states.get(this)!
			return session.discover(session.current())
		}
	}
	for (const [group, methods] of captured) {
		const groupStates = new WeakMap<RpcTarget, { session: Session; controller: AbortController }>()
		class Group extends RpcTarget {
			constructor(session: Session) {
				super()
				groupStates.set(this, { session, controller: new AbortController() })
			}
			[Symbol.dispose]() {
				groupStates.get(this)!.controller.abort()
			}
		}
		for (const [method, fact] of methods) {
			Object.defineProperty(Group.prototype, method, {
				async value(this: Group, input: unknown) {
					const { session, controller } = groupStates.get(this)!
					const linked = linkAbortSignals(session.signal, controller.signal)
					try {
						return await session.invoke(group, method, fact, input, linked.signal!)
					} finally {
						linked.dispose()
					}
				},
			})
		}
		Object.defineProperty(Root.prototype, group, {
			get(this: Root) {
				const session = states.get(this)!
				if (isSignalAborted(session.signal)) throw stopped(session.signal)
				const groups = session.current()
				if (groups !== initial) {
					let found = false
					try {
						for (const method of methods.keys()) {
							if (lookup(groups, group, method)) {
								found = true
								break
							}
						}
					} catch (error) {
						throw session.fault(error)
					}
					if (!found) throw unavailable()
				}
				return new Group(session)
			},
		})
	}

	return Object.freeze({
		manifest,
		openSession(execute: Execute<Node>, sessionOptions: CommandSessionOptions<Node> = {}) {
			const session = new Session(execute, sessionOptions)
			return discoveryEnabled ? new DiscoveryRoot(session) : new Root(session)
		},
	})
}
