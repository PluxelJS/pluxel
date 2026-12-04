import { deepFreeze } from '../internal/freeze'
import { compareStrings } from '../internal/compare'
import { CommandError, type Command, type CommandContext, type Registration } from '../types'
import { compileMount, configError, type CompiledEntry } from './compile'
import { snapshotCommand } from '../snapshot'
import { ArgvCursor } from './tokenize'
import { parseCandidate, syntaxError } from './parse'
import type {
	ArgvCommandDescriptor,
	ArgvInput,
	ArgvMountOptions,
	ArgvResolution,
	ArgvRouterOptions,
} from './types'

type TrieNode<Ctx extends CommandContext> = {
	next: Map<string, TrieNode<Ctx>>
	entry?: CompiledEntry<Ctx>
	route?: string
}

export class ArgvRouter<Ctx extends CommandContext = CommandContext, Output = unknown> {
	private readonly caseInsensitive: boolean
	private readonly maxTextLength: number
	private readonly entries = new Set<CompiledEntry<Ctx>>()
	private readonly root: TrieNode<Ctx> = { next: new Map() }
	private revision = 0
	private listRevision = -1
	private listCache: readonly ArgvCommandDescriptor[] = []

	constructor(options?: ArgvRouterOptions) {
		this.caseInsensitive = options?.caseInsensitive !== false
		const maxTextLength = options?.maxTextLength ?? 16 * 1024
		if (!Number.isSafeInteger(maxTextLength) || maxTextLength <= 0) {
			throw new CommandError('COMMAND_CONFIG', 'Invalid command configuration', {
				message: 'argv maxTextLength must be a positive safe integer',
				details: { field: 'maxTextLength', reason: 'invalid_limit' },
			})
		}
		this.maxTextLength = maxTextLength
	}

	bind<I, O extends Output>(
		command: Command<I, O, Ctx>,
		overrides?: ArgvMountOptions<NoInfer<I>>,
	): Registration {
		const captured = snapshotCommand(command)
		const { name, descriptor } = captured
		const layout = compileMount(descriptor, overrides)
		const entry = { command: captured, ...layout }
		this.assertRoutesAvailable(entry)
		this.insertRoutes(entry)
		this.entries.add(entry)
		this.bumpRevision()
		let active = true
		const dispose = () => {
			if (!active) return
			active = false
			this.entries.delete(entry)
			this.removeRoutes(entry)
			this.bumpRevision()
		}
		return Object.freeze({ name, dispose, [Symbol.dispose]: dispose })
	}

	/** Look up one complete route for a carrier that has already decoded its input. */
	commandAt(route: string): Command<any, Output, Ctx> | undefined {
		return this.nodeAt(route.split(' '))?.entry?.command as Command<any, Output, Ctx> | undefined
	}

	private nodeAt(tokens: readonly string[]): TrieNode<Ctx> | undefined {
		let node = this.root
		for (const token of tokens) {
			const next = node.next.get(this.normalize(token))
			if (!next) return undefined
			node = next
		}
		return node
	}

	resolve(input: ArgvInput): ArgvResolution<Ctx, Output> | undefined {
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
		const cursor = new ArgvCursor(raw)
		const matched = this.match(cursor)
		if (!matched) return undefined
		return {
			raw,
			command: matched.entry.command as Command<any, Output, Ctx>,
			route: matched.route,
			candidate: parseCandidate(matched.entry, cursor),
		}
	}

	list(): readonly ArgvCommandDescriptor[] {
		if (this.listRevision === this.revision) return this.listCache
		this.listCache = deepFreeze(
			[...this.entries.values()]
				.map((entry) => entry.descriptor)
				.sort((left, right) => compareStrings(left.routes[0]!, right.routes[0]!)),
		)
		this.listRevision = this.revision
		return this.listCache
	}

	private normalize(value: string): string {
		return this.caseInsensitive ? value.toLowerCase() : value
	}

	private match(cursor: ArgvCursor) {
		let node = this.root
		let best: { entry: CompiledEntry<Ctx>; route: string; position: number } | undefined
		while (node.next.size > 0) {
			let token
			try {
				token = cursor.next()
			} catch (error) {
				if (!best?.entry.tail) throw error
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
		if (best) cursor.position = best.position
		return best
	}

	private assertRoutesAvailable(entry: CompiledEntry<Ctx>): void {
		const names = new Set<string>()
		for (const routeTokens of entry.tokenizedRoutes) {
			const route = this.normalize(routeTokens.join(' '))
			if (names.has(route))
				throw configError(
					`Command "${entry.command.name}" repeats route "${route}"`,
					entry.command.name,
					'routes',
					'route_conflict',
				)
			names.add(route)
			const node = this.nodeAt(routeTokens)
			if (node?.entry) {
				throw configError(
					`Route "${routeTokens.join(' ')}" for "${entry.descriptor.name}" is already bound to "${node.entry.descriptor.name}"`,
					entry.command.name,
					'routes',
					'route_conflict',
				)
			}
		}
	}

	private insertRoutes(entry: CompiledEntry<Ctx>): void {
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

	private removeRoutes(entry: CompiledEntry<Ctx>): void {
		for (const routeTokens of entry.tokenizedRoutes) {
			const path: Array<{ parent: TrieNode<Ctx>; key: string; node: TrieNode<Ctx> }> = []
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

	private bumpRevision(): void {
		this.revision += 1
		this.listRevision = -1
	}
}

export function createArgvRouter<Ctx extends CommandContext = CommandContext, Output = unknown>(
	options?: ArgvRouterOptions,
): ArgvRouter<Ctx, Output> {
	return new ArgvRouter<Ctx, Output>(options)
}
