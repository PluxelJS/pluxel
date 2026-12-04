import type { CommandAnnotations, PublishedCommandDescriptor } from '../types'
import type { ArgvBinding } from '../argv/types'
import { checkedExports, assertRpcMethodName, type CommandExports } from './export'
import { compareStrings } from '../internal/compare'
import { deepFreeze } from '../internal/freeze'
import { canonicalJson, cloneJsonValue, isStrictJsonSnapshot, sameJsonFact } from '../internal/json'
import { schemaReferences, visitSchema } from '../schema-references'
import { assertCommandWireSchema } from '../wire-schema'
import { checkFields } from '../argv/compile'
import { commandAnnotations } from '../internal/annotations'
import { assertCommandAccess } from '../internal/command-access'

export type CommandManifestEntry = {
	readonly access?: PublishedCommandDescriptor['access']
	readonly group: string
	readonly method: string
	readonly description: string
	readonly inputSchema: Readonly<Record<string, unknown>>
	readonly outputSchema: Readonly<Record<string, unknown>>
	readonly rejectionDetailsSchema?: Readonly<Record<string, unknown>>
	readonly cli?: ArgvBinding<any>
	readonly annotations?: CommandAnnotations
}

export type CommandManifest = {
	readonly schemaVersion: 2
	readonly digest: string
	readonly commands: readonly (CommandManifestEntry & { readonly contractHash: string })[]
}

type WireContract = Pick<
	PublishedCommandDescriptor,
	'inputSchema' | 'outputSchema' | 'rejectionDetailsSchema' | 'access'
>

const cachedSchemas = new WeakMap<Readonly<Record<string, unknown>>, string>()
const annotationKeys = [
	'title',
	'description',
	'examples',
	'$comment',
	'readOnly',
	'writeOnly',
	'deprecated',
]
function schemaFingerprint(schema: Readonly<Record<string, unknown>>): string {
	const cached = cachedSchemas.get(schema)
	if (cached !== undefined) return cached
	const semantic = cloneJsonValue(schema) as Record<string, unknown>
	visitSchema(semantic, (node) => {
		for (const key of annotationKeys) delete node[key]
		// Required properties and enum membership do not depend on array order.
		if (Array.isArray(node.required)) node.required.sort(compareStrings)
		if (Array.isArray(node.enum))
			node.enum.sort((a, b) => compareStrings(canonicalJson(a), canonicalJson(b)))
	})
	const encoded = canonicalJson(semantic)
	if (isStrictJsonSnapshot(schema)) cachedSchemas.set(schema, encoded)
	return encoded
}

export function wireContractFingerprint(member: WireContract): string {
	return canonicalJson([
		schemaFingerprint(member.inputSchema),
		schemaFingerprint(member.outputSchema),
		member.rejectionDetailsSchema ? schemaFingerprint(member.rejectionDetailsSchema) : null,
		member.access ?? null,
	])
}

async function sha256(data: string): Promise<string> {
	const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data))
	return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function commandManifestEntry(
	group: string,
	method: string,
	member: PublishedCommandDescriptor,
): CommandManifestEntry {
	return {
		group,
		method,
		...(member.access ? { access: member.access } : {}),
		description: member.description,
		inputSchema: member.inputSchema,
		outputSchema: member.outputSchema,
		...(member.rejectionDetailsSchema
			? { rejectionDetailsSchema: member.rejectionDetailsSchema }
			: {}),
		...(member.cli ? { cli: member.cli } : {}),
		...(member.annotations ? { annotations: member.annotations } : {}),
	}
}

export async function commandManifestFromEntries(
	entries: readonly CommandManifestEntry[],
): Promise<CommandManifest> {
	const ordered = [...entries].sort(
		(a, b) => compareStrings(a.group, b.group) || compareStrings(a.method, b.method),
	)
	const commands = await Promise.all(
		ordered.map(async (entry) => {
			const contractHash = await sha256(
				canonicalJson([entry.group, entry.method, wireContractFingerprint(entry)]),
			)
			return Object.assign({}, entry, { contractHash })
		}),
	)
	return manifestFromHashedEntries(commands)
}

export async function manifestFromHashedEntries(
	commands: CommandManifest['commands'],
): Promise<CommandManifest> {
	const digest = await sha256(canonicalJson([2, ...commands.map((entry) => entry.contractHash)]))
	return deepFreeze({ schemaVersion: 2 as const, digest, commands })
}

export async function createCommandManifest<Node>(
	members: CommandExports<Node>,
): Promise<CommandManifest> {
	const checked = checkedExports(members, { validateCli: true })
	const entries = Object.entries(checked).flatMap(([group, methods]) =>
		Object.entries(methods).map(([method, member]) => commandManifestEntry(group, method, member)),
	)
	return commandManifestFromEntries(entries)
}

/** Validate a detached public manifest, including its method and catalog digests. */
export async function readCommandManifest(value: unknown): Promise<CommandManifest> {
	const input = cloneJsonValue(value) as CommandManifest
	checkFields('manifest', 'manifest', input, ['schemaVersion', 'digest', 'commands'])
	if (input.schemaVersion !== 2 || !Array.isArray(input.commands))
		throw new TypeError('Expected a version 2 command manifest')
	const visited = new Set<string>()
	for (const entry of input.commands) {
		checkFields('manifest', 'member', entry, [
			'group',
			'method',
			'description',
			'inputSchema',
			'outputSchema',
			'rejectionDetailsSchema',
			'cli',
			'annotations',
			'access',
			'contractHash',
		])
		assertRpcMethodName(entry.group, 'group')
		assertRpcMethodName(entry.method, entry.group)
		const key = JSON.stringify([entry.group, entry.method])
		if (visited.has(key)) throw new TypeError(`Duplicate command member ${key}`)
		visited.add(key)
		if (
			typeof entry.description !== 'string' ||
			!entry.description.trim() ||
			entry.description.length > 4_000
		)
			throw new TypeError(`Invalid command description for ${key}`)
		assertCommandWireSchema(entry.inputSchema, key, 'input')
		if (schemaReferences(entry.inputSchema).chain(entry.inputSchema).at(-1)?.type !== 'object')
			throw new TypeError(`Expected object input for ${key}`)
		assertCommandWireSchema(entry.outputSchema, key, 'output')
		if (entry.rejectionDetailsSchema)
			assertCommandWireSchema(entry.rejectionDetailsSchema, key, 'output')
		if (entry.annotations !== undefined) commandAnnotations(entry.annotations)
		assertCommandAccess(key, entry.access, entry.inputSchema)
	}
	const manifest = await commandManifestFromEntries(input.commands)
	const hashes = new Map(
		input.commands.map((entry) => [
			JSON.stringify([entry.group, entry.method]),
			entry.contractHash,
		]),
	)
	if (
		manifest.digest !== input.digest ||
		manifest.commands.some(
			(entry) => hashes.get(JSON.stringify([entry.group, entry.method])) !== entry.contractHash,
		)
	)
		throw new TypeError('Command manifest does not match its digest or method hashes')
	return manifest
}

export type CommandExportChange = {
	readonly group: string
	readonly method: string
	readonly kind: 'added' | 'metadata' | 'removed' | 'contract-changed'
}

/** Order-independent manifest comparison. Schema changes are conservatively marked breaking. */
export function diffCommandExports(
	previous: CommandManifest,
	next: CommandManifest,
): {
	readonly compatible: boolean
	readonly changes: readonly CommandExportChange[]
} {
	const id = ({ group, method }: CommandManifestEntry) => JSON.stringify([group, method])
	const before = new Map(previous.commands.map((member) => [id(member), member]))
	const after = new Map(next.commands.map((member) => [id(member), member]))
	const changes: CommandExportChange[] = []
	for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
		const left = before.get(key)
		const right = after.get(key)
		if (sameJsonFact(left, right)) continue
		const { group, method } = (right ?? left)!
		changes.push({
			group,
			method,
			kind: !left
				? 'added'
				: !right
					? 'removed'
					: left.contractHash === right.contractHash
						? 'metadata'
						: 'contract-changed',
		})
	}
	return deepFreeze({
		compatible: changes.every(({ kind }) => kind === 'added' || kind === 'metadata'),
		changes,
	})
}
