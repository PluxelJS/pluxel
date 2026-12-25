import type { PublishedCommandDescriptor } from '../types'
import { assertCommandKeywords } from '../compile'
import { assertErrorReasons } from '../failures'
import { commandApiMembers, type CommandApi } from '../internal/command-api'
import { assertCommandPath, splitCommandPath } from '../internal/path'
import { assertCommandRpcSchemas } from './rpc-schema'
import { comparePaths, compareStrings } from '../internal/compare'
import { deepFreeze } from '../internal/freeze'
import { canonicalJson, cloneJsonValue, isStrictJsonSnapshot, sameJsonFact } from '../internal/json'
import { visitSchema } from '../schema-references'
import { checkFields, compileMount } from '../argv/compile'
import { commandAnnotations } from '../internal/annotations'
import { assertRequiredContexts } from '../internal/required-contexts'

export type CommandManifestEntry = Omit<PublishedCommandDescriptor, 'name'> & {
	readonly path: string
}

export type CommandManifestMember = CommandManifestEntry & {
	readonly contractHash: string
}

const manifestSchemaVersion = 6

export type CommandManifest = {
	readonly schemaVersion: typeof manifestSchemaVersion
	readonly digest: string
	readonly commands: readonly CommandManifestMember[]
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
					entry.annotations.effect,
					entry.requiredContexts ?? null,
					entry.errorReasons ?? null,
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

export function checkCommandEntries(entries: readonly CommandManifestEntry[]): void {
	const paths = new Set<string>()
	for (const entry of entries) {
		checkFields('manifest', 'member', entry, [
			'path',
			'title',
			'description',
			'keywords',
			'inputSchema',
			'outputSchema',
			'cli',
			'annotations',
			'requiredContexts',
			'errorReasons',
			'contractHash',
		])
		const { path, title, description, keywords } = entry
		assertCommandPath(path)
		if (paths.has(path)) throw new TypeError('Duplicate command member ' + JSON.stringify(path))
		paths.add(path)
		if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 256))
			throw new TypeError('Invalid command title at ' + path)
		if (typeof description !== 'string' || !description.trim() || description.length > 4000)
			throw new TypeError('Invalid command description at ' + path)
		assertCommandKeywords(keywords, path)
		assertCommandRpcSchemas(entry.inputSchema, entry.outputSchema, path)
		assertRequiredContexts(entry.requiredContexts, path)
		assertErrorReasons(entry.errorReasons, path)
		if (entry.annotations === undefined)
			throw new TypeError('Missing command annotations at ' + path)
		commandAnnotations(entry.annotations, true)
	}
	for (const { path } of entries) {
		const segments = path.split('.')
		for (let length = 1; length < segments.length; length++) {
			const prefix = segments.slice(0, length).join('.')
			if (paths.has(prefix))
				throw new TypeError('Command path also names a group ' + JSON.stringify(prefix))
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
		if (entry.cli !== undefined) {
			const segments = splitCommandPath(entry.path)
			compileMount({ ...entry, name: segments.at(-1)! }, undefined, segments)
		}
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
	const hashes = new Map(input.commands.map(({ path, contractHash }) => [path, contractHash]))
	const manifest = await commandManifestFromEntries(input.commands)
	if (
		manifest.digest !== input.digest ||
		manifest.commands.some((entry) => hashes.get(entry.path) !== entry.contractHash)
	)
		throw new TypeError('Command manifest does not match its digest or method hashes')
	return manifest
}

export type CommandManifestChange = {
	readonly path: string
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
	const before = new Map(previous.commands.map((member) => [member.path, member]))
	const after = new Map(next.commands.map((member) => [member.path, member]))
	const changes: CommandManifestChange[] = []
	for (const path of [...new Set([...before.keys(), ...after.keys()])].sort(comparePaths)) {
		const left = before.get(path)
		const right = after.get(path)
		if (sameJsonFact(left, right)) continue
		changes.push({
			path,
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

export { assertCommandPath }
