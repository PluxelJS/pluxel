import { newHttpBatchRpcSession, type RpcTarget } from 'capnweb'
import { checkFields, compileMount, normalizeRoutes, type CompiledLayout } from '../argv/compile'
import { parseCandidate, syntaxError } from '../argv/parse'
import { prepareArgvInput } from '../argv/router'
import type { ArgvBinding, ArgvMountOptions } from '../argv/types'
import { compareStrings } from '../internal/compare'
import { deepFreeze } from '../internal/freeze'
import { cloneJsonValue } from '../internal/json'
import { assertCommandWireSchema } from '../wire-schema'
import { assertRpcMethodName } from './export'

type Member = {
	readonly group: string
	readonly method: string
}

/** Public entries from a generated package's commands.json export. */
export type CommandManifestEntry = Member & {
	readonly description: string
	readonly inputSchema: Readonly<Record<string, unknown>>
	readonly outputSchema: Readonly<Record<string, unknown>>
	readonly cli?: ArgvBinding<any>
}

export type CommandShortcut = Member &
	Pick<ArgvMountOptions<any>, 'description' | 'cli'> & {
		readonly route: string
	}

type Mounted = { member: CommandManifestEntry; layout: CompiledLayout }
type Group = Map<string, Mounted>
type DynamicApi = RpcTarget & Record<string, () => DynamicGroup>
type DynamicGroup = RpcTarget & Record<string, (input: Record<string, unknown>) => Promise<unknown>>

function mountMembers(members: readonly CommandManifestEntry[]): Map<string, Group> {
	const snapshot = cloneJsonValue(members) as readonly CommandManifestEntry[]
	if (!Array.isArray(snapshot)) throw new TypeError('Expected a command manifest array')
	const groups = new Map<string, Group>()
	for (const member of snapshot as readonly CommandManifestEntry[]) {
		checkFields('manifest', 'member', member, [
			'group',
			'method',
			'description',
			'inputSchema',
			'outputSchema',
			'cli',
		])
		const { group, method } = member
		assertRpcMethodName(group, 'group')
		assertRpcMethodName(method, group)
		const label = group + '.' + method
		assertCommandWireSchema(member.inputSchema, label, 'input')
		assertCommandWireSchema(member.outputSchema, label, 'output')
		if (member.cli !== undefined)
			checkFields(label, 'cli', member.cli, ['routes', 'options', 'positionals', 'tail'])
		const layout = compileMount({ ...member, name: method }, undefined, [group, method])
		let methods = groups.get(group)
		if (!methods) groups.set(group, (methods = new Map()))
		if (methods.has(method)) throw new TypeError(`Duplicate command member ${label}`)
		methods.set(method, { member, layout })
	}
	return groups
}

function mountShortcuts(
	groups: Map<string, Group>,
	reserved: Set<string>,
	shortcuts: readonly CommandShortcut[],
	updatingMembers: boolean,
) {
	const routes = new Set<string>()
	const index = new Map<string, Mounted>()
	const diagnostics: { route: string; message: string }[] = []
	const groupNames = new Set(reserved)
	for (const shortcut of shortcuts) {
		checkFields('shortcut', 'shortcut', shortcut, [
			'route',
			'group',
			'method',
			'description',
			'cli',
		])
		assertRpcMethodName(shortcut.group, 'shortcut group')
		assertRpcMethodName(shortcut.method, 'shortcut method')
		groupNames.add(shortcut.group)
	}
	let maxWords = 0
	for (const { route, group, method, ...overrides } of shortcuts) {
		normalizeRoutes(method, [route])
		if (routes.has(route)) throw new TypeError(`Duplicate shortcut "${route}"`)
		routes.add(route)
		const words = route.split(' ')
		try {
			if (groupNames.has(words[0]!))
				throw new TypeError(`Shortcut "${route}" conflicts with public group "${words[0]}"`)
			const mounted = groups.get(group)?.get(method)
			if (!mounted) {
				diagnostics.push({ route, message: `Member ${group}.${method} is unavailable` })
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

/** Compile a detached public contract and caller-supplied shortcut decisions. */
export function createRemoteCommandCli(
	members: readonly CommandManifestEntry[],
	initialShortcuts: readonly CommandShortcut[] = [],
) {
	let groups = mountMembers(members)
	let reserved = new Set(groups.keys())
	let shortcuts = cloneJsonValue(initialShortcuts) as readonly CommandShortcut[]
	let mounted = mountShortcuts(groups, reserved, shortcuts, false)
	function match(argv: readonly string[]): Mounted | undefined {
		const first = argv[0]
		if (first === undefined) return undefined
		if (reserved.has(first)) return groups.get(first)?.get(argv[1]!)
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
			const result = mountShortcuts(groups, reserved, config, false)
			shortcuts = config
			mounted = result
		},
		/** Revalidate shortcuts against a replacement contract. Retain group names while offline. */
		updateMembers(next: readonly CommandManifestEntry[]) {
			const nextGroups = mountMembers(next)
			const names = new Set([...reserved, ...nextGroups.keys()])
			const result = mountShortcuts(nextGroups, names, shortcuts, true)
			groups = nextGroups
			reserved = names
			mounted = result
		},
		get diagnostics() {
			return mounted.diagnostics
		},
		list(prefix: readonly string[] = []) {
			const entries: Mounted[] = []
			for (const group of groups.values()) entries.push(...group.values())
			entries.push(...mounted.index.values())
			return entries
				.filter(({ layout }) => prefix.every((word, i) => layout.tokenizedRoutes[0]?.[i] === word))
				.map(({ layout }) => layout.descriptor)
				.sort((a, b) => compareStrings(a.routes[0]!, b.routes[0]!))
		},
		resolve(argv: readonly string[]) {
			const entry = match(argv)
			if (!entry) return undefined
			const {
				layout,
				member: { group, method },
			} = entry
			const { source, tokens } = prepareArgvInput(argv)
			if (source.length > 16 * 1024)
				throw syntaxError('Command input exceeds 16384 characters', { reason: 'input_too_long' })
			const candidate = parseCandidate(layout, tokens, layout.tokenizedRoutes[0]!.length, source)
			return {
				group,
				method,
				candidate,
				async invoke(request: Request): Promise<unknown> {
					using api = newHttpBatchRpcSession<DynamicApi>(request)
					using capability = api[group]!()
					return await capability[method]!(candidate)
				},
			}
		},
	}
}
