import { expect, it } from 'vitest'
import { createCommandManifest, diffCommandExports, readCommandManifest } from '../src/sdk'
import { projectCommandTools } from '../src/mcp'

const descriptor = {
	name: 'internal.command',
	node: { key: 'local-only' },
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
	const baseline = await createCommandManifest({ 'notes.all': { 'read one': descriptor } })
	const metadata = await createCommandManifest({
		'notes.all': {
			'read one': {
				...descriptor,
				inputSchema: { ...descriptor.inputSchema, description: 'Edited annotation.' },
			},
			'read another': descriptor,
		},
	})
	expect(diffCommandExports(baseline, metadata)).toMatchObject({
		compatible: true,
		changes: [{ kind: 'added' }, { kind: 'metadata' }],
	})
	expect(await readCommandManifest(JSON.parse(JSON.stringify(baseline)))).toEqual(baseline)
	const changed = await createCommandManifest({
		'notes.all': { 'read one': { ...descriptor, outputSchema: { type: 'number' } } },
	})
	expect(diffCommandExports(baseline, changed)).toMatchObject({
		compatible: false,
		changes: [{ kind: 'contract-changed' }],
	})
	await expect(readCommandManifest({ ...changed, digest: baseline.digest })).rejects.toThrow(
		'digest',
	)
})

it('pins required contexts to the method contract and validates canonical metadata on import', async () => {
	const manifest = (requiredContexts: readonly string[]) =>
		createCommandManifest({ notes: { read: { ...descriptor, requiredContexts } } })
	const first = await manifest(['request.origin', 'account.session', 'account.session'])
	const next = await manifest(['request.origin', 'account.session', 'application.tenant'])
	const reordered = await manifest(['account.session', 'request.origin'])
	const withoutContexts = await manifest([])
	expect(first.schemaVersion).toBe(3)
	expect(first.commands[0]?.requiredContexts).toEqual(['account.session', 'request.origin'])
	expect(reordered.digest).toBe(first.digest)
	expect(withoutContexts.commands[0]).not.toHaveProperty('requiredContexts')
	expect(diffCommandExports(first, next)).toMatchObject({
		compatible: false,
		changes: [{ kind: 'contract-changed' }],
	})
	expect(next.digest).not.toBe(first.digest)
	expect(await readCommandManifest(JSON.parse(JSON.stringify(first)))).toEqual(first)
	await expect(readCommandManifest({ ...first, schemaVersion: 2 })).rejects.toThrow('version 3')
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
	const manifest = await createCommandManifest({
		'notes.all': { 'read one': { ...descriptor, requiredContexts: ['account.session'] } },
	})
	const [projected] = projectCommandTools(manifest)
	expect(projected).toMatchObject({
		group: 'notes.all',
		method: 'read one',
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
	const plain = await createCommandManifest({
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
	const colliding = await createCommandManifest({
		'notes.all': { 'read one': descriptor },
		notes_all: { read_one: descriptor },
	})
	expect(() => projectCommandTools(colliding)).toThrow('conflicts')
})

it('resolves a nested MCP reference after its earlier declaration is rewritten', async () => {
	const manifest = await createCommandManifest({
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
