import type { PublishedCommandDescriptor } from '../types'
import { commandApiMembers, type CommandApi } from '../static-api'
import { assertCommandRpcSchemas, assertRpcMethodName } from './rpc-schema'
import { compareStrings } from '../internal/compare'
import { deepFreeze } from '../internal/freeze'
import { canonicalJson, cloneJsonValue, isStrictJsonSnapshot, sameJsonFact } from '../internal/json'
import { visitSchema } from '../schema-references'
import { checkFields, compileMount } from '../argv/compile'
import { commandAnnotations } from '../internal/annotations'
import { assertRequiredContexts } from '../internal/required-contexts'

export type CommandManifestEntry = Omit<PublishedCommandDescriptor, 'name'> & {
	readonly path: readonly string[]
}

const manifestSchemaVersion = 4

export type CommandManifest = {
	readonly schemaVersion: typeof manifestSchemaVersion
	readonly digest: string
	readonly commands: readonly (CommandManifestEntry & { readonly contractHash: string })[]
}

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

async function sha256(data: string): Promise<string> {
	const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data))
	return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function commandManifestFromEntries(
	entries: readonly CommandManifestEntry[],
): Promise<CommandManifest> {
	const ordered = [...entries].sort((a, b) => comparePaths(a.path, b.path))
	const commands = await Promise.all(
		ordered.map(async (entry) => {
			const contractHash = await sha256(
				canonicalJson([
					entry.path,
					schemaFingerprint(entry.inputSchema),
					schemaFingerprint(entry.outputSchema),
					entry.requiredContexts ?? null,
				]),
			)
			return Object.assign({}, entry, { contractHash })
		}),
	)
	return manifestFromHashedEntries(commands)
}

export async function manifestFromHashedEntries(
	commands: CommandManifest['commands'],
): Promise<CommandManifest> {
	const digest = await sha256(
		canonicalJson([manifestSchemaVersion, ...commands.map((entry) => entry.contractHash)]),
	)
	return deepFreeze({ schemaVersion: manifestSchemaVersion, digest, commands })
}

function comparePaths(a: readonly string[], b: readonly string[]): number {
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		const order = compareStrings(a[i]!, b[i]!)
		if (order !== 0) return order
	}
	return a.length - b.length
}

export function assertCommandPath(path: readonly string[]): void {
	if (!Array.isArray(path) || path.length === 0)
		throw new TypeError('Expected a nonempty command path')
	const label = JSON.stringify(path)
	for (const segment of path) assertRpcMethodName(segment, label)
	if (path[0] === 'describeCommands')
		throw new TypeError('describeCommands is reserved for discovery')
}

export function checkCommandEntries(entries: readonly CommandManifestEntry[]): void {
	const paths = new Set<string>()
	for (const entry of entries) {
		checkFields('manifest', 'member', entry, [
			'path',
			'description',
			'inputSchema',
			'outputSchema',
			'cli',
			'annotations',
			'requiredContexts',
			'contractHash',
		])
		const { path, description } = entry
		assertCommandPath(path)
		const key = JSON.stringify(path)
		if (paths.has(key)) throw new TypeError('Duplicate command member ' + key)
		paths.add(key)
		const label = path.join('.')
		if (typeof description !== 'string' || !description.trim() || description.length > 4000)
			throw new TypeError('Invalid command description at ' + label)
		assertCommandRpcSchemas(entry.inputSchema, entry.outputSchema, label)
		assertRequiredContexts(entry.requiredContexts, label)
		if (entry.annotations !== undefined) commandAnnotations(entry.annotations)
	}
	for (const { path } of entries) {
		for (let length = 1; length < path.length; length++) {
			const prefix = JSON.stringify(path.slice(0, length))
			if (paths.has(prefix)) throw new TypeError('Command path also names a group ' + prefix)
		}
	}
}

/** Derive the detached contract from the application's static command API. */
export async function createCommandManifest(api: CommandApi): Promise<CommandManifest> {
	const members = api?.[commandApiMembers]
	if (!members) throw new TypeError('Expected a static API from defineCommandApi')
	const entries: CommandManifestEntry[] = []
	for (const { path, descriptor } of members) {
		const { name: _name, ...contract } = descriptor
		entries.push({ path, ...contract })
	}
	checkCommandEntries(entries)
	checkLayouts(entries)
	return commandManifestFromEntries(entries)
}

function checkLayouts(entries: readonly CommandManifestEntry[]): void {
	for (const entry of entries) {
		if (entry.cli !== undefined)
			compileMount({ ...entry, name: entry.path.at(-1)! }, undefined, entry.path)
	}
}

/** Validate a detached public manifest, including its method and catalog digests. */
export async function readCommandManifest(value: unknown): Promise<CommandManifest> {
	const input = cloneJsonValue(value) as CommandManifest
	checkFields('manifest', 'manifest', input, ['schemaVersion', 'digest', 'commands'])
	if (input.schemaVersion !== manifestSchemaVersion || !Array.isArray(input.commands))
		throw new TypeError('Expected a version ' + manifestSchemaVersion + ' command manifest')
	checkCommandEntries(input.commands)
	checkLayouts(input.commands)
	const hashes = new Map(
		input.commands.map(({ path, contractHash }) => [JSON.stringify(path), contractHash]),
	)
	const manifest = await commandManifestFromEntries(input.commands)
	if (
		manifest.digest !== input.digest ||
		manifest.commands.some((entry) => hashes.get(JSON.stringify(entry.path)) !== entry.contractHash)
	)
		throw new TypeError('Command manifest does not match its digest or method hashes')
	return manifest
}

export type CommandManifestChange = {
	readonly path: readonly string[]
	readonly kind: 'added' | 'metadata' | 'removed' | 'contract-changed'
}

/** Order-independent manifest comparison. Schema changes are conservatively marked breaking. */
export function diffCommandManifests(
	previous: CommandManifest,
	next: CommandManifest,
): {
	readonly compatible: boolean
	readonly changes: readonly CommandManifestChange[]
} {
	const id = ({ path }: CommandManifestEntry) => JSON.stringify(path)
	const before = new Map(previous.commands.map((member) => [id(member), member]))
	const after = new Map(next.commands.map((member) => [id(member), member]))
	const changes: CommandManifestChange[] = []
	for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
		const left = before.get(key)
		const right = after.get(key)
		if (sameJsonFact(left, right)) continue
		changes.push({
			path: [...(right ?? left)!.path],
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
