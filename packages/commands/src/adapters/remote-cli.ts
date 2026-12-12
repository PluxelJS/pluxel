import {
	newHttpBatchRpcSession,
	newWebSocketRpcSession,
	type RpcCompatible,
	type RpcStub,
	type RpcTarget,
} from 'capnweb'
import { checkFields, compileMount, normalizeRoutes, type CompiledLayout } from '../argv/compile'
import { parseCandidate, syntaxError } from '../argv/parse'
import { ArgvCursor } from '../argv/tokenize'
import type { ArgvCommandDescriptor, ArgvMountOptions } from '../argv/types'
import { compareStrings } from '../internal/compare'
import { deepFreeze } from '../internal/freeze'
import { cloneJsonValue } from '../internal/json'
import { InputValidationError } from '../failures'
import type { CommandAnnotations } from '../types'
import { compileWireSchema } from '../schema'
import { rejected } from './failure'
import {
	assertCommandPath,
	checkCommandEntries,
	readCommandManifest,
	type CommandManifestEntry,
} from './manifest'

export type CommandShortcut = Pick<ArgvMountOptions<any>, 'description' | 'cli'> & {
	readonly path: readonly string[]
	readonly route: string
}

type Mounted = { member: CommandManifestEntry; layout: CompiledLayout }
type DiscoveryApi = RpcTarget & { describeCommands(): Promise<unknown> }

function mountMembers(members: readonly CommandManifestEntry[]) {
	const snapshot = deepFreeze(cloneJsonValue(members) as readonly CommandManifestEntry[])
	if (!Array.isArray(snapshot)) throw new TypeError('Expected a command manifest array')
	checkCommandEntries(snapshot)
	const index = new Map<string, Mounted>()
	const firstWords = new Set<string>()
	let maxDepth = 0
	for (const member of snapshot) {
		const { path } = member
		const layout = compileMount({ ...member, name: path.at(-1)! }, undefined, path)
		index.set(JSON.stringify(path), { member, layout })
		firstWords.add(path[0]!)
		maxDepth = Math.max(maxDepth, path.length)
	}
	return { index, firstWords, maxDepth }
}

export type CommandConnection = Request | { url: string; signal?: AbortSignal }

async function useTransport<Api extends RpcCompatible<Api>, Output>(
	connection: CommandConnection,
	use: (api: RpcStub<Api>) => Promise<Output>,
): Promise<Output> {
	const { url, signal } = connection
	signal?.throwIfAborted()
	const endpoint = new URL(url)
	if (endpoint.protocol === 'ws:' || endpoint.protocol === 'wss:') {
		const socket = new WebSocket(endpoint)
		const abort = () => socket.close()
		signal?.addEventListener('abort', abort, { once: true })
		try {
			using api = newWebSocketRpcSession<Api>(socket)
			return await use(api)
		} catch (error) {
			signal?.throwIfAborted()
			throw error
		} finally {
			signal?.removeEventListener('abort', abort)
			socket.close()
		}
	}
	if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:')
		throw new TypeError('Expected an HTTP or WebSocket command endpoint')
	using api = newHttpBatchRpcSession<Api>(
		connection instanceof Request ? connection : new Request(url, { signal }),
	)
	return await use(api)
}

/** Call only the endpoint's opt-in, session-authorized metadata method. */
export async function discoverCommandManifest(
	connection: CommandConnection,
): Promise<import('./manifest').CommandManifest> {
	return useTransport<DiscoveryApi, import('./manifest').CommandManifest>(connection, async (api) =>
		readCommandManifest(cloneJsonValue(await api.describeCommands(), { ignoreSymbols: true })),
	)
}

function mountShortcuts(
	members: Map<string, Mounted>,
	reserved: Set<string>,
	shortcuts: readonly CommandShortcut[],
	updatingMembers: boolean,
) {
	if (!Array.isArray(shortcuts)) throw new TypeError('Expected a command shortcuts array')
	const routes = new Set<string>()
	const index = new Map<string, Mounted>()
	const diagnostics: { route: string; message: string }[] = []
	const firstWords = new Set(reserved)
	for (const shortcut of shortcuts) {
		checkFields('shortcut', 'shortcut', shortcut, ['route', 'path', 'description', 'cli'])
		assertCommandPath(shortcut.path)
		firstWords.add(shortcut.path[0]!)
	}
	let maxWords = 0
	for (const { route, path, ...overrides } of shortcuts) {
		const method = path.at(-1)!
		normalizeRoutes(method, [route])
		if (routes.has(route)) throw new TypeError(`Duplicate shortcut "${route}"`)
		routes.add(route)
		const words = route.split(' ')
		try {
			if (firstWords.has(words[0]!))
				throw new TypeError(
					`Shortcut "${route}" conflicts with public command prefix "${words[0]}"`,
				)
			const mounted = members.get(JSON.stringify(path))
			if (!mounted) {
				diagnostics.push({ route, message: `Member ${path.join('.')} is unavailable` })
				continue
			}
			const { member } = mounted
			const layout = compileMount({ ...member, name: method }, { ...overrides, routes: [route] })
			index.set(route, { member, layout })
			maxWords = Math.max(maxWords, words.length)
		} catch (error) {
			if (!updatingMembers) throw error
			diagnostics.push({ route, message: error instanceof Error ? error.message : String(error) })
		}
	}
	return {
		index,
		maxWords,
		diagnostics: deepFreeze(diagnostics) as readonly Readonly<{ route: string; message: string }>[],
	}
}

export interface RemoteCommandCliOptions {
	readonly preflight?: boolean
	readonly maxTextLength?: number
}

export interface RemoteCommandCli {
	setShortcuts(next: readonly CommandShortcut[]): void
	updateMembers(next: readonly CommandManifestEntry[]): void
	readonly diagnostics: readonly Readonly<{ route: string; message: string }>[]
	list(prefix?: readonly string[]): ArgvCommandDescriptor[]
	resolve(
		argv: readonly string[],
		structured?: { readonly input: unknown },
	):
		| {
				readonly path: readonly string[]
				readonly candidate: unknown
				readonly annotations: CommandAnnotations | undefined
				invoke(connection: CommandConnection): Promise<unknown>
		  }
		| undefined
}

/** Compile a detached public contract and caller-supplied shortcut decisions. */
export function createRemoteCommandCli(
	members: readonly CommandManifestEntry[],
	initialShortcuts: readonly CommandShortcut[] = [],
	options?: RemoteCommandCliOptions,
): RemoteCommandCli {
	const maxTextLength = options?.maxTextLength ?? 16 * 1024
	if (!Number.isSafeInteger(maxTextLength) || maxTextLength <= 0)
		throw new TypeError('Expected a positive maxTextLength')
	let canonical = mountMembers(members)
	const validators = new WeakMap<CommandManifestEntry, ReturnType<typeof compileWireSchema>>()
	let reserved = new Set(canonical.firstWords)
	let shortcuts = cloneJsonValue(initialShortcuts) as readonly CommandShortcut[]
	let mounted = mountShortcuts(canonical.index, reserved, shortcuts, false)
	function match(argv: readonly string[]): Mounted | undefined {
		const first = argv[0]
		if (first === undefined) return undefined
		if (reserved.has(first)) {
			for (let count = 1; count <= Math.min(argv.length, canonical.maxDepth); count++) {
				const entry = canonical.index.get(JSON.stringify(argv.slice(0, count)))
				if (entry) return entry
			}
			return undefined
		}
		for (let count = Math.min(argv.length, mounted.maxWords); count > 0; count--) {
			const words = argv.slice(0, count)
			// A single argv token containing a space must not match two shortcut words.
			if (words.some((word) => word.includes(' '))) continue
			const shortcut = mounted.index.get(words.join(' '))
			if (shortcut) return shortcut
		}
		return undefined
	}
	return {
		/** Install a replacement configuration atomically. Missing members stay pending. */
		setShortcuts(next: readonly CommandShortcut[]) {
			const config = cloneJsonValue(next) as readonly CommandShortcut[]
			const result = mountShortcuts(canonical.index, reserved, config, false)
			shortcuts = config
			mounted = result
		},
		/** Revalidate shortcuts against a replacement contract. Retain command prefixes while offline. */
		updateMembers(next: readonly CommandManifestEntry[]) {
			const nextMembers = mountMembers(next)
			const names = new Set([...reserved, ...nextMembers.firstWords])
			const result = mountShortcuts(nextMembers.index, names, shortcuts, true)
			canonical = nextMembers
			reserved = names
			mounted = result
		},
		get diagnostics() {
			return mounted.diagnostics
		},
		list(prefix: readonly string[] = []) {
			const entries = [...canonical.index.values(), ...mounted.index.values()]
			return entries
				.filter(({ layout }) => prefix.every((word, i) => layout.tokenizedRoutes[0]?.[i] === word))
				.map(({ layout }) => layout.descriptor)
				.sort((a, b) => compareStrings(a.routes[0]!, b.routes[0]!))
		},
		resolve(argv: readonly string[], structured?: { readonly input: unknown }) {
			const entry = match(argv)
			if (!entry) return undefined
			const { layout, member } = entry
			const { path } = member
			const cursor = new ArgvCursor(argv)
			cursor.position = layout.tokenizedRoutes[0]!.length
			if (structured && cursor.rest !== undefined)
				throw new TypeError('JSON input cannot be combined with command arguments')
			if (cursor.source.length > maxTextLength)
				throw syntaxError(`Command input exceeds ${maxTextLength} characters`, {
					reason: 'input_too_long',
				})
			const candidate = structured ? structured.input : parseCandidate(layout, cursor)
			return {
				path,
				candidate,
				annotations: member.annotations,
				async invoke(connection: CommandConnection): Promise<unknown> {
					if (options?.preflight !== false) {
						let validator = validators.get(member)
						if (!validator) {
							validator = compileWireSchema(member.inputSchema)
							validators.set(member, validator)
						}
						const checked = validator.validateInput(candidate)
						if (checked.ok !== true)
							throw rejected(
								new InputValidationError({
									message: 'Invalid command input',
									issues: checked.issues,
								}),
							)
					}
					return useTransport<RpcTarget, unknown>(connection, async (api) => {
						const target = path.reduce<unknown>(
							(value, key) => (value as Record<string, unknown>)[key],
							api,
						)
						const output = await (target as (input: unknown) => Promise<unknown>)(candidate)
						// Cap’n Web may include a disposer on composite return values.
						return cloneJsonValue(output, { ignoreSymbols: true })
					})
				},
			}
		},
	}
}
