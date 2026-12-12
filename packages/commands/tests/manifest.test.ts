import { expect, it } from 'vitest'
import {
	createCommandManifest,
	diffCommandManifests,
	readCommandManifest,
} from '@pluxel/commands/manifest'
import { projectCommandTools } from '../src/mcp'
import { staticApi } from './fixtures/static-api'

function manifestOf(tree: Parameters<typeof staticApi>[0]) {
	return createCommandManifest(staticApi(tree))
}

const descriptor = {
	name: 'internal.command',
	description: 'Read a tree.',
	inputSchema: {
		$ref: 'Lookup',
		$defs: {
			Lookup: {
				$id: 'Lookup',
				type: 'object',
				properties: { id: { type: 'string' } },
				required: ['id'],
			},
		},
	},
	outputSchema: { type: 'string' },
	annotations: { readOnly: true },
}

it('distinguishes metadata edits, addition and breaking method changes', async () => {
	const baseline = await manifestOf({ 'notes.all': { 'read one': descriptor } })
	const metadata = await manifestOf({
		'notes.all': {
			'read one': {
				...descriptor,
				inputSchema: { ...descriptor.inputSchema, description: 'Edited annotation.' },
			},
			'read another': descriptor,
		},
	})
	expect(diffCommandManifests(baseline, metadata)).toMatchObject({
		compatible: true,
		changes: [{ kind: 'added' }, { kind: 'metadata' }],
	})
	expect(await readCommandManifest(JSON.parse(JSON.stringify(baseline)))).toEqual(baseline)
	const changed = await manifestOf({
		'notes.all': { 'read one': { ...descriptor, outputSchema: { type: 'number' } } },
	})
	expect(diffCommandManifests(baseline, changed)).toMatchObject({
		compatible: false,
		changes: [{ kind: 'contract-changed' }],
	})
	await expect(readCommandManifest({ ...changed, digest: baseline.digest })).rejects.toThrow(
		'digest',
	)
})

it('pins required contexts to the method contract and validates canonical metadata on import', async () => {
	const manifest = (requiredContexts: readonly string[]) =>
		manifestOf({ notes: { read: { ...descriptor, requiredContexts } } })
	const first = await manifest(['account.session', 'request.origin'])
	const next = await manifest(['account.session', 'application.tenant', 'request.origin'])
	expect(first.schemaVersion).toBe(4)
	expect(first.commands[0]?.requiredContexts).toEqual(['account.session', 'request.origin'])
	expect(diffCommandManifests(first, next)).toMatchObject({
		compatible: false,
		changes: [{ kind: 'contract-changed' }],
	})
	expect(next.digest).not.toBe(first.digest)
	expect(await readCommandManifest(JSON.parse(JSON.stringify(first)))).toEqual(first)
	await expect(readCommandManifest({ ...first, schemaVersion: 2 })).rejects.toThrow('version 4')
	await expect(
		readCommandManifest({
			...first,
			commands: [{ ...first.commands[0], requiredContexts: ['request.origin', 'account.session'] }],
		}),
	).rejects.toThrow('sorted unique context names')
	await expect(
		readCommandManifest({
			...first,
			commands: [{ ...first.commands[0], requiredContexts: ['account.session'] }],
		}),
	).rejects.toThrow('digest or method hashes')
	await expect(manifest([' '])).rejects.toThrow('nonempty context name')
})

it('rewrites named references for MCP object tools and detects normalization conflicts', async () => {
	const manifest = await manifestOf({
		'notes.all': { 'read one': { ...descriptor, requiredContexts: ['account.session'] } },
	})
	const [projected] = projectCommandTools(manifest)
	expect(projected).toMatchObject({
		path: ['notes.all', 'read one'],
		wrapOutput: true,
		requiredContexts: ['account.session'],
		tool: {
			name: 'notes_all_read_one',
			annotations: { readOnlyHint: true },
			inputSchema: {
				type: 'object',
				$defs: { contract: { $ref: '#/$defs/contract/$defs/Lookup' } },
			},
			outputSchema: {
				type: 'object',
				properties: { value: { $ref: '#/$defs/contract' } },
			},
		},
	})
	expect(JSON.stringify(projected)).not.toContain('"$id"')
	const plain = await manifestOf({
		notes: {
			list: {
				...descriptor,
				inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } },
				outputSchema: {
					type: 'object',
					properties: { items: { type: 'array', items: { type: 'string' } } },
				},
			},
		},
	})
	const [plainTool] = projectCommandTools(plain)
	expect(plainTool?.tool.inputSchema).not.toHaveProperty('$defs')
	expect(plainTool?.tool.outputSchema).not.toHaveProperty('$defs')
	const colliding = await manifestOf({
		'notes.all': { 'read one': descriptor },
		notes_all: { read_one: descriptor },
	})
	expect(() => projectCommandTools(colliding)).toThrow('conflicts')
})

it('resolves a nested MCP reference after its earlier declaration is rewritten', async () => {
	const manifest = await manifestOf({
		notes: {
			find: {
				...descriptor,
				inputSchema: {
					type: 'object',
					$defs: { Key: { $id: 'Key', type: 'string' } },
					properties: { id: { $ref: 'Key' } },
				},
			},
		},
	})
	const [projected] = projectCommandTools(manifest)
	expect(projected!.tool.inputSchema.properties).toEqual({
		id: { $ref: '#/$defs/contract/$defs/Key' },
	})
	expect(manifest.commands[0]!.inputSchema.$defs).toEqual({ Key: { $id: 'Key', type: 'string' } })
})

it('hashes root commands and nested paths, rejecting malformed or overlapping paths', async () => {
	const manifest = await manifestOf({ ping: descriptor, notes: { admin: { read: descriptor } } })
	expect(manifest.commands.map(({ path }) => path)).toEqual([['notes', 'admin', 'read'], ['ping']])
	const copy = structuredClone(manifest)
	expect(projectCommandTools(copy).map(({ tool }) => tool.name)).toEqual([
		'notes_admin_read',
		'ping',
	])
	const moved = await manifestOf({ ping: descriptor, notes: { users: { read: descriptor } } })
	expect(diffCommandManifests(copy, moved)).toEqual({
		compatible: false,
		changes: [
			{ path: ['notes', 'admin', 'read'], kind: 'removed' },
			{ path: ['notes', 'users', 'read'], kind: 'added' },
		],
	})
	expect(Object.isFrozen(copy.commands[0]!.path)).toBe(false)
	const [nested, root] = manifest.commands
	await expect(
		readCommandManifest({ ...manifest, commands: [nested, { ...root, path: ['notes'] }] }),
	).rejects.toThrow('also names a group')
	await expect(readCommandManifest({ ...manifest, commands: [nested, nested] })).rejects.toThrow(
		'Duplicate command member',
	)
	await expect(
		readCommandManifest({ ...manifest, commands: [{ ...root, path: [] }] }),
	).rejects.toThrow('nonempty command path')
	await expect(
		readCommandManifest({ ...manifest, commands: [{ ...root, path: ['describeCommands'] }] }),
	).rejects.toThrow('reserved for discovery')
})
