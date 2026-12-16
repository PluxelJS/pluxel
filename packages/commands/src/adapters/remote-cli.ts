import {
	newHttpBatchRpcSession,
	newWebSocketRpcSession,
	type RpcCompatible,
	type RpcStub,
} from 'capnweb'
import { checkFields, compileMount, normalizeRoutes, type CompiledLayout } from '../argv/compile'
import { parseCandidate, syntaxError } from '../argv/parse'
import { ArgvCursor } from '../argv/tokenize'
import type { ArgvCommandDescriptor, ArgvMountOptions } from '../argv/types'
import { compareStrings } from '../internal/compare'
import { deepFreeze } from '../internal/freeze'
import { cloneJsonValue } from '../internal/json'
import { assertCommandPath, splitCommandPath } from '../internal/path'
import { InputValidationError } from '../failures'
import type { CommandAnnotations } from '../types'
import { compileWireSchema } from '../schema'
import type { CommandGatewayCatalogRpc, CommandGatewayRpc } from './capnweb'
import { rejected } from './failure'
import {
	checkCommandEntries,
	readCommandManifest,
	type CommandManifest,
	type CommandManifestEntry,
} from './manifest'

export type CommandShortcut = Pick<ArgvMountOptions<any>, 'description' | 'cli'> & {
	readonly path: string
	readonly route: string
}

type Mounted = {
	member: CommandManifestEntry
	segments: readonly string[]
	layout: CompiledLayout
}
type MountedShortcut = Mounted & { words: readonly string[] }

function mountMembers(members: readonly CommandManifestEntry[]) {
	const snapshot = deepFreeze(cloneJsonValue(members) as readonly CommandManifestEntry[])
	if (!Array.isArray(snapshot)) throw new TypeError('Expected a command manifest array')
	checkCommandEntries(snapshot)
	const index = new Map<string, Mounted>()
	const firstWords = new Set<string>()
	let maxDepth = 0
	for (const member of snapshot) {
		const segments = splitCommandPath(member.path)
		const layout = compileMount({ ...member, name: segments.at(-1)! }, undefined, segments)
		index.set(member.path, { member, segments, layout })
		firstWords.add(segments[0]!)
		maxDepth = Math.max(maxDepth, segments.length)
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

/** Fetch and verify the full manifest via the endpoint's orthogonal `catalog.manifest()` method. */
export async function discoverCommandManifest(
	connection: CommandConnection,
): Promise<CommandManifest> {
	return useTransport<CommandGatewayCatalogRpc, CommandManifest>(connection, async (api) =>
		readCommandManifest(cloneJsonValue(await api.catalog.manifest(), { ignoreSymbols: true })),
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
	const index = new Map<string, MountedShortcut>()
	const diagnostics: { route: string; message: string }[] = []
	const firstWords = new Set(reserved)
	for (const shortcut of shortcuts) {
		checkFields('shortcut', 'shortcut', shortcut, ['route', 'path', 'description', 'cli'])
		assertCommandPath(shortcut.path)
		firstWords.add(shortcut.path.split('.')[0]!)
	}
	let maxWords = 0
	for (const { route, path, ...overrides } of shortcuts) {
		const segments = splitCommandPath(path)
		const method = segments.at(-1)!
		normalizeRoutes(method, [route])
		if (routes.has(route)) throw new TypeError(`Duplicate shortcut "${route}"`)
		routes.add(route)
		const words = route.split(' ')
		try {
			if (firstWords.has(words[0]!))
				throw new TypeError(
					`Shortcut "${route}" conflicts with public command prefix "${words[0]}"`,
				)
			const mounted = members.get(path)
			if (!mounted) throw new TypeError(`Shortcut "${route}" targets unknown command ${path}`)
			const layout = compileMount({ ...mounted.member, name: method }, overrides, words)
			index.set(route, { member: mounted.member, segments, words, layout })
			maxWords = Math.max(maxWords, words.length)
		} catch (error) {
			if (!updatingMembers) throw error
			diagnostics.push({ route, message: error instanceof Error ? error.message : String(error) })
		}
	}
	return { index, maxWords, diagnostics: deepFreeze(diagnostics) }
}

function invalidInput(
	issues: readonly { path?: readonly (string | number)[]; code?: string; message: string }[],
): Error {
	return rejected(
		new InputValidationError({
			message: 'Invalid command input',
			issues: issues.map(({ path, code, message }) => ({
				message,
				...(path ? { path: [...path] } : {}),
				...(code ? { code } : {}),
			})),
		}),
	)
}

export type RemoteCommandCliOptions = {
	readonly shortcuts?: readonly CommandShortcut[]
	/** Keep offline route prefixes reserved when resolving against a live subset. */
	readonly reservedFirstWords?: readonly string[]
}

export type RemoteCommandCli = {
	readonly diagnostics: readonly { readonly route: string; readonly message: string }[]
	help(route?: string): readonly ArgvCommandDescriptor[]
	resolve(
		tokens: readonly string[],
		options?: { readonly input?: unknown },
	): {
		readonly path: string
		readonly route: string
		readonly descriptor: ArgvCommandDescriptor
		readonly annotations?: CommandAnnotations
		readonly candidate: unknown
		invoke(connection: CommandConnection): Promise<unknown>
	}
}

/** Match canonical public paths and optional shortcut routes for a remote Cap’n Web CLI. */
export function createRemoteCommandCli(
	members: readonly CommandManifestEntry[],
	options?: RemoteCommandCliOptions,
): RemoteCommandCli {
	const mounted = mountMembers(members)
	const reserved = new Set([...mounted.firstWords, ...(options?.reservedFirstWords ?? [])])
	const shortcuts = mountShortcuts(
		mounted.index,
		reserved,
		options?.shortcuts ?? [],
		options?.reservedFirstWords !== undefined,
	)
	const descriptors = [...mounted.index.values(), ...shortcuts.index.values()]
		.map(({ layout }) => layout.descriptor)
		.sort((a, b) => compareStrings(a.routes[0]!, b.routes[0]!))
	const validators = new Map<string, ReturnType<typeof compileWireSchema>>()

	function validate(member: CommandManifestEntry, candidate: unknown): unknown {
		let compiled = validators.get(member.path)
		if (!compiled) validators.set(member.path, (compiled = compileWireSchema(member.inputSchema)))
		const checked = compiled.validateInput(candidate)
		if (checked.ok !== true) throw invalidInput(checked.issues)
		return checked.value
	}

	function match(tokens: readonly string[]) {
		if (!Array.isArray(tokens) || tokens.some((token) => typeof token !== 'string'))
			throw new TypeError('Expected CLI token strings')
		for (let length = Math.min(shortcuts.maxWords, tokens.length); length > 0; length--) {
			const route = tokens.slice(0, length).join(' ')
			const hit = shortcuts.index.get(route)
			if (hit && hit.words.length === length && hit.words.every((w, i) => w === tokens[i])) {
				return { hit, consumed: length, route }
			}
		}
		for (let length = Math.min(mounted.maxDepth, tokens.length); length > 0; length--) {
			const path = tokens.slice(0, length).join('.')
			const hit = mounted.index.get(path)
			if (hit && hit.segments.length === length && hit.segments.every((s, i) => s === tokens[i])) {
				return { hit, consumed: length, route: tokens.slice(0, length).join(' ') }
			}
		}
		const available = descriptors.map((item) => item.routes[0]!).join(', ')
		throw new TypeError(
			`Unknown command ${JSON.stringify(tokens.join(' '))}` +
				(available ? `. Available: ${available}` : ''),
		)
	}

	return Object.freeze({
		diagnostics: shortcuts.diagnostics,
		help(route?: string) {
			if (route === undefined) return descriptors
			const trimmed = route.trim()
			return descriptors.filter((item) =>
				item.routes.some(
					(candidate) => candidate === trimmed || candidate.startsWith(trimmed + ' '),
				),
			)
		},
		resolve(tokens: readonly string[], call?: { readonly input?: unknown }) {
			const { hit, consumed, route } = match(tokens)
			const rest = tokens.slice(consumed)
			let raw: unknown
			if (call && 'input' in call && call.input !== undefined) {
				if (rest.length > 0)
					throw syntaxError(`Unexpected argument "${rest[0]}"`, {
						reason: 'unexpected_positional',
						at: { raw: rest[0]! },
					})
				raw = call.input
			} else {
				raw = parseCandidate(hit.layout, new ArgvCursor(rest))
			}
			const candidate = validate(hit.member, raw)
			const path = hit.member.path
			return Object.freeze({
				path,
				route,
				descriptor: hit.layout.descriptor,
				...(hit.member.annotations ? { annotations: hit.member.annotations } : {}),
				candidate,
				invoke(connection: CommandConnection) {
					return useTransport<CommandGatewayRpc, unknown>(connection, (api) =>
						api.invoke(path, candidate),
					)
				},
			})
		},
	})
}
