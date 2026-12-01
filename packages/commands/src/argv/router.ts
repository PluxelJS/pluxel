import { deepFreeze } from '../internal/freeze'
import { compareStrings } from '../internal/compare'
import { CommandError, type Command, type CommandContext, type Registration } from '../types'
import { compileMount, configError, type CompiledEntry } from './compile'
import { snapshotCommand } from '../snapshot'
import { tokenizeArgv } from './tokenize'
import { parseCandidate, syntaxError } from './parse'
import type {
	ArgvCommandDescriptor,
	ArgvInput,
	ArgvMountOptions,
	ArgvResolution,
	ArgvRouterOptions,
	ArgvToken,
} from './types'

type TrieNode<Ctx extends CommandContext> = {
	next: Map<string, TrieNode<Ctx>>
	entry?: CompiledEntry<Ctx>
	route?: string
	consumed?: number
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
		const prepared = prepareArgvInput(input)
		if (prepared.source.length > this.maxTextLength) {
			throw syntaxError(`Command input exceeds ${this.maxTextLength} characters`, {
				reason: 'input_too_long',
			})
		}
		const { source, tokens } = prepared
		const matched = this.match(tokens)
		if (!matched) return undefined
		return {
			command: matched.entry.command as Command<any, Output, Ctx>,
			route: matched.route,
			candidate: parseCandidate(matched.entry, tokens, matched.consumed, source),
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

	private match(tokens: readonly ArgvToken[]) {
		let node = this.root
		let best: { entry: CompiledEntry<Ctx>; route: string; consumed: number } | undefined
		for (let index = 0; index < tokens.length; index += 1) {
			const next = node.next.get(this.normalize(tokens[index]!.value))
			if (!next) break
			node = next
			if (node.entry && node.route && node.consumed !== undefined) {
				best = { entry: node.entry, route: node.route, consumed: node.consumed }
			}
		}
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
			node.consumed = routeTokens.length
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
			delete node.consumed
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

export function prepareArgvInput(input: ArgvInput): { source: string; tokens: ArgvToken[] } {
	if (typeof input === 'string') return { source: input, tokens: tokenizeArgv(input) }
	const source = argvInputSource(input)
	let offset = 0
	const tokens = input.map((value) => {
		const start = offset
		const end = start + value.length
		offset = end + 1
		return { value, raw: value, start, end }
	})
	return { source, tokens }
}

function argvInputSource(input: ArgvInput): string {
	return typeof input === 'string' ? input : input.join(' ')
}

export function createArgvRouter<Ctx extends CommandContext = CommandContext, Output = unknown>(
	options?: ArgvRouterOptions,
): ArgvRouter<Ctx, Output> {
	return new ArgvRouter<Ctx, Output>(options)
}
