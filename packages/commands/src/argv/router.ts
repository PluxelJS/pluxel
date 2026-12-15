import { deepFreeze } from '../internal/freeze'
import { compareStrings } from '../internal/compare'
import { CommandConfigError } from '../failures'
import { type CommandDescriptor, type Command, type CommandContext } from '../types'
import type {
	ArgvRegistration,
	ArgvCommandDescriptor,
	ArgvInput,
	ArgvMatch,
	ArgvLiteralSpan,
	ArgvMountOptions,
	ArgvResolution,
	ArgvRouterOptions,
} from './types'
import { compileMount, configError, type CompiledLayout } from './compile'
import { snapshotCommand, snapshotDescriptor } from '../snapshot'
import { ArgvCursor } from './tokenize'
import { parseCandidate, syntaxError } from './parse'

type CompiledEntry<T> = CompiledLayout & { target: T }

type TrieNode<T> = {
	next: Map<string, TrieNode<T>>
	entry?: CompiledEntry<T>
	route?: string
}

/** Compiled argv grammar with caller-owned targets. Matching does not consume arguments. */
export class ArgvRoutes<T> {
	private readonly caseInsensitive: boolean
	private readonly maxTextLength: number
	private readonly entries = new Set<CompiledEntry<T>>()
	private readonly root: TrieNode<T> = { next: new Map() }
	private listCache?: readonly ArgvCommandDescriptor[]

	constructor(options?: ArgvRouterOptions) {
		this.caseInsensitive = options?.caseInsensitive !== false
		const maxTextLength = options?.maxTextLength ?? 16 * 1024
		if (!Number.isSafeInteger(maxTextLength) || maxTextLength <= 0) {
			throw new CommandConfigError({
				message: 'argv maxTextLength must be a positive safe integer',
				details: { field: 'maxTextLength', reason: 'invalid_limit' },
			})
		}
		this.maxTextLength = maxTextLength
	}

	bind(
		descriptor: CommandDescriptor,
		target: T,
		overrides?: ArgvMountOptions<any>,
	): ArgvRegistration {
		const layout = compileMount(snapshotDescriptor(descriptor), overrides)
		const entry = { target, ...layout }
		this.assertRoutesAvailable(entry)
		this.insertRoutes(entry)
		this.entries.add(entry)
		this.listCache = undefined
		let active = true
		const dispose = () => {
			if (!active) return
			active = false
			this.entries.delete(entry)
			this.removeRoutes(entry)
			this.listCache = undefined
		}
		return Object.freeze({
			name: entry.descriptor.name,
			descriptor: entry.descriptor,
			dispose,
			[Symbol.dispose]: dispose,
		})
	}

	/** Look up one complete route for a carrier that has already decoded its input. */
	lookup(route: string): T | undefined {
		return this.nodeAt(route.split(' '))?.entry?.target
	}

	private nodeAt(tokens: readonly string[]): TrieNode<T> | undefined {
		let node = this.root
		for (const token of tokens) {
			const next = node.next.get(this.normalize(token))
			if (!next) return undefined
			node = next
		}
		return node
	}

	match(input: ArgvInput, literals?: readonly ArgvLiteralSpan[]): ArgvMatch<T> | undefined {
		const raw = typeof input === 'string' ? input : Object.freeze([...input])
		const length =
			typeof raw === 'string'
				? raw.length
				: raw.reduce((total, value, i) => total + value.length + Number(i > 0), 0)
		if (length > this.maxTextLength) {
			throw syntaxError(`Command input exceeds ${this.maxTextLength} characters`, {
				reason: 'input_too_long',
			})
		}
		const cursor = new ArgvCursor(raw, literals)
		const matched = this.longestRoute(cursor)
		if (!matched) return undefined
		return {
			raw,
			target: matched.entry.target,
			route: matched.route,
			parse() {
				cursor.position = matched.position
				return parseCandidate(matched.entry, cursor)
			},
		}
	}

	list(): readonly ArgvCommandDescriptor[] {
		if (this.listCache) return this.listCache
		this.listCache = deepFreeze(
			[...this.entries.values()]
				.map((entry) => entry.descriptor)
				.sort((left, right) => compareStrings(left.routes[0]!, right.routes[0]!)),
		)
		return this.listCache
	}

	private normalize(value: string): string {
		return this.caseInsensitive ? value.toLowerCase() : value
	}

	private longestRoute(cursor: ArgvCursor) {
		let node = this.root
		let best: { entry: CompiledEntry<T>; route: string; position: number } | undefined
		while (node.next.size > 0) {
			let token
			try {
				token = cursor.next()
			} catch (error) {
				if (!best) throw error
				break
			}
			if (!token) break
			const next = node.next.get(this.normalize(token.value))
			if (!next) break
			node = next
			if (node.entry && node.route) {
				best = { entry: node.entry, route: node.route, position: cursor.position }
			}
		}
		return best
	}

	private assertRoutesAvailable(entry: CompiledEntry<T>): void {
		const names = new Set<string>()
		for (const routeTokens of entry.tokenizedRoutes) {
			const route = this.normalize(routeTokens.join(' '))
			if (names.has(route))
				throw configError(
					`Command "${entry.descriptor.name}" repeats route "${route}"`,
					entry.descriptor.name,
					'routes',
					'route_conflict',
				)
			names.add(route)
			const node = this.nodeAt(routeTokens)
			if (node?.entry) {
				throw configError(
					`Route "${routeTokens.join(' ')}" for "${entry.descriptor.name}" is already bound to "${node.entry.descriptor.name}"`,
					entry.descriptor.name,
					'routes',
					'route_conflict',
				)
			}
		}
	}

	private insertRoutes(entry: CompiledEntry<T>): void {
		for (const routeTokens of entry.tokenizedRoutes) {
			let node = this.root
			for (const token of routeTokens) {
				const normalized = this.normalize(token)
				let next = node.next.get(normalized)
				if (!next) {
					next = { next: new Map() }
					node.next.set(normalized, next)
				}
				node = next
			}
			node.entry = entry
			node.route = routeTokens.join(' ')
		}
	}

	private removeRoutes(entry: CompiledEntry<T>): void {
		for (const routeTokens of entry.tokenizedRoutes) {
			const path: Array<{ parent: TrieNode<T>; key: string; node: TrieNode<T> }> = []
			let node = this.root
			for (const token of routeTokens) {
				const key = this.normalize(token)
				const next = node.next.get(key)
				if (!next) break
				path.push({ parent: node, key, node: next })
				node = next
			}
			if (node.entry !== entry) continue
			delete node.entry
			delete node.route
			for (let index = path.length - 1; index >= 0; index -= 1) {
				const current = path[index]!
				if (current.node.entry || current.node.next.size > 0) break
				current.parent.next.delete(current.key)
			}
		}
	}
}

/** Standalone commands can resolve their full candidate in a single operation. */
export class ArgvRouter<Ctx extends CommandContext = CommandContext, Output = unknown> {
	private readonly routes: ArgvRoutes<Command<any, Output, Ctx>>

	constructor(options?: ArgvRouterOptions) {
		this.routes = new ArgvRoutes(options)
	}

	bind<I, O extends Output>(
		command: Command<I, O, Ctx>,
		overrides?: ArgvMountOptions<NoInfer<I>>,
	): ArgvRegistration {
		const captured = snapshotCommand(command)
		return this.routes.bind(captured.descriptor, captured, overrides)
	}

	commandAt(route: string): Command<any, Output, Ctx> | undefined {
		return this.routes.lookup(route)
	}

	resolve(input: ArgvInput): ArgvResolution<Ctx, Output> | undefined {
		const match = this.routes.match(input)
		if (!match) return undefined
		return { raw: match.raw, command: match.target, route: match.route, candidate: match.parse() }
	}

	list(): readonly ArgvCommandDescriptor[] {
		return this.routes.list()
	}
}

export function createArgvRouter<Ctx extends CommandContext = CommandContext, Output = unknown>(
	options?: ArgvRouterOptions,
): ArgvRouter<Ctx, Output> {
	return new ArgvRouter<Ctx, Output>(options)
}
