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
	annotations: { effect: 'read' as const },
}

it('distinguishes metadata edits, addition and breaking method changes (including effect changes)', async () => {
	const baseline = await manifestOf({ notes: { 'read-one': descriptor } })
	const metadata = await manifestOf({
		notes: {
			'read-one': {
				...descriptor,
				title: 'Read One',
				keywords: ['fetch note'],
				inputSchema: { ...descriptor.inputSchema, description: 'Edited annotation.' },
			},
			'read-another': descriptor,
		},
	})
	expect(baseline.schemaVersion).toBe(6)
	expect(diffCommandManifests(baseline, metadata)).toMatchObject({
		compatible: true,
		changes: [
			{ path: 'notes.read-another', kind: 'added' },
			{ path: 'notes.read-one', kind: 'metadata' },
		],
	})
	expect(await readCommandManifest(JSON.parse(JSON.stringify(baseline)))).toEqual(baseline)
	expect(await readCommandManifest(JSON.parse(JSON.stringify(metadata)))).toEqual(metadata)

	const changed = await manifestOf({
		notes: { 'read-one': { ...descriptor, outputSchema: { type: 'number' } } },
	})
	expect(diffCommandManifests(baseline, changed)).toMatchObject({
		compatible: false,
		changes: [{ path: 'notes.read-one', kind: 'contract-changed' }],
	})
	await expect(readCommandManifest({ ...changed, digest: baseline.digest })).rejects.toThrow(
		'digest',
	)

	// Changing annotations.effect (read -> write -> destructive) changes contractHash and manifest.digest.
	const writeManifest = await manifestOf({
		notes: { 'read-one': { ...descriptor, annotations: { effect: 'write', idempotent: true } } },
	})
	const destructiveManifest = await manifestOf({
		notes: {
			'read-one': { ...descriptor, annotations: { effect: 'destructive', idempotent: true } },
		},
	})
	expect(writeManifest.commands[0]?.contractHash).not.toBe(baseline.commands[0]?.contractHash)
	expect(destructiveManifest.commands[0]?.contractHash).not.toBe(
		writeManifest.commands[0]?.contractHash,
	)
	expect(writeManifest.digest).not.toBe(baseline.digest)
	expect(destructiveManifest.digest).not.toBe(writeManifest.digest)
	expect(diffCommandManifests(baseline, writeManifest)).toMatchObject({
		compatible: false,
		changes: [{ path: 'notes.read-one', kind: 'contract-changed' }],
	})
	expect(diffCommandManifests(baseline, destructiveManifest)).toMatchObject({
		compatible: false,
		changes: [{ path: 'notes.read-one', kind: 'contract-changed' }],
	})
})

it('pins requiredContexts and errorReasons to contractHash in manifest v6 and validates canonical metadata', async () => {
	const manifest = (requiredContexts?: readonly string[], errorReasons?: readonly string[]) =>
		manifestOf({
			notes: {
				read: {
					...descriptor,
					...(requiredContexts !== undefined ? { requiredContexts } : {}),
					...(errorReasons !== undefined ? { errorReasons } : {}),
				},
			},
		})

	const first = await manifest(
		['account.session', 'request.origin'],
		['missing_note', 'rate_limited'],
	)
	const withExtraContext = await manifest(
		['account.session', 'application.tenant', 'request.origin'],
		['missing_note', 'rate_limited'],
	)
	const withExtraError = await manifest(
		['account.session', 'request.origin'],
		['missing_note', 'note_archived', 'rate_limited'],
	)
	const withoutErrors = await manifest(['account.session', 'request.origin'])

	expect(first.schemaVersion).toBe(6)
	expect(first.commands[0]).toMatchObject({
		path: 'notes.read',
		requiredContexts: ['account.session', 'request.origin'],
		errorReasons: ['missing_note', 'rate_limited'],
	})

	expect(diffCommandManifests(first, withExtraContext)).toMatchObject({
		compatible: false,
		changes: [{ path: 'notes.read', kind: 'contract-changed' }],
	})
	expect(withExtraContext.digest).not.toBe(first.digest)

	expect(diffCommandManifests(first, withExtraError)).toMatchObject({
		compatible: false,
		changes: [{ path: 'notes.read', kind: 'contract-changed' }],
	})
	expect(withExtraError.commands[0]?.contractHash).not.toBe(first.commands[0]?.contractHash)
	expect(withExtraError.digest).not.toBe(first.digest)
	expect(withoutErrors.commands[0]?.contractHash).not.toBe(first.commands[0]?.contractHash)

	expect(await readCommandManifest(JSON.parse(JSON.stringify(first)))).toEqual(first)
	await expect(readCommandManifest({ ...first, schemaVersion: 5 })).rejects.toThrow('version 6')
	const { annotations: _omittedAnnotations, ...withoutAnnotations } = first.commands[0]!
	await expect(
		readCommandManifest({
			...first,
			commands: [withoutAnnotations],
		}),
	).rejects.toThrow('Missing command annotations')
	await expect(
		readCommandManifest({
			...first,
			commands: [{ ...first.commands[0], annotations: { readOnly: true } }],
		}),
	).rejects.toThrow('Invalid command annotation "readOnly"')
	await expect(
		readCommandManifest({
			...first,
			commands: [{ ...first.commands[0], annotations: { effect: 'read', idempotent: true } }],
		}),
	).rejects.toThrow('Read commands cannot declare annotations.idempotent')
	await expect(
		readCommandManifest({
			...first,
			commands: [{ ...first.commands[0], title: '  ' }],
		}),
	).rejects.toThrow('Invalid command title')
	await expect(
		readCommandManifest({
			...first,
			commands: [{ ...first.commands[0], keywords: [] }],
		}),
	).rejects.toThrow('keywords')
	await expect(
		readCommandManifest({
			...first,
			commands: [{ ...first.commands[0], keywords: ['dup', 'DUP'] }],
		}),
	).rejects.toThrow('normalized unique keywords')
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

	// errorReasons canonical validation on readCommandManifest
	await expect(
		readCommandManifest({
			...first,
			commands: [{ ...first.commands[0], errorReasons: [] }],
		}),
	).rejects.toThrow('nonempty sorted array')
	await expect(
		readCommandManifest({
			...first,
			commands: [{ ...first.commands[0], errorReasons: ['rate_limited', 'missing_note'] }],
		}),
	).rejects.toThrow('sorted unique error reasons')
	await expect(
		readCommandManifest({
			...first,
			commands: [{ ...first.commands[0], errorReasons: ['missing_note', 'missing_note'] }],
		}),
	).rejects.toThrow('sorted unique error reasons')
	await expect(
		readCommandManifest({
			...first,
			commands: [{ ...first.commands[0], errorReasons: ['NotSnakeCase'] }],
		}),
	).rejects.toThrow('snake_case error reason')
	await expect(
		readCommandManifest({
			...first,
			commands: [{ ...first.commands[0], errorReasons: ['missing_note'] }],
		}),
	).rejects.toThrow('digest or method hashes')
})

it('rewrites named references for MCP object tools, projects tool.title and effect hints, propagates errorReasons, and detects normalization conflicts', async () => {
	const manifest = await manifestOf({
		notes: {
			all: {
				read_one: {
					...descriptor,
					title: 'Read One Note',
					requiredContexts: ['account.session'],
					errorReasons: ['missing_note'],
				},
			},
		},
	})
	const [projected] = projectCommandTools(manifest)
	expect(projected).toMatchObject({
		path: 'notes.all.read_one',
		wrapOutput: true,
		requiredContexts: ['account.session'],
		errorReasons: ['missing_note'],
		tool: {
			name: 'notes_all_read_one',
			title: 'Read One Note',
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
	expect(projected?.tool.annotations).toEqual({ readOnlyHint: true })
	expect('title' in (projected?.tool.annotations ?? {})).toBe(false)
	expect('destructiveHint' in (projected?.tool.annotations ?? {})).toBe(false)
	expect('idempotentHint' in (projected?.tool.annotations ?? {})).toBe(false)
	expect(JSON.stringify(projected)).not.toContain('"$id"')

	const effectsManifest = await manifestOf({
		ops: {
			read: { ...descriptor, annotations: { effect: 'read' } },
			writePlain: { ...descriptor, annotations: { effect: 'write' } },
			writeIdem: { ...descriptor, annotations: { effect: 'write', idempotent: true } },
			destroyPlain: { ...descriptor, annotations: { effect: 'destructive' } },
			destroyNonIdem: { ...descriptor, annotations: { effect: 'destructive', idempotent: false } },
		},
	})
	const byPath = new Map(projectCommandTools(effectsManifest).map((t) => [t.path, t.tool]))
	expect(byPath.get('ops.read')?.annotations).toEqual({ readOnlyHint: true })
	expect(byPath.get('ops.writePlain')?.annotations).toEqual({
		readOnlyHint: false,
		destructiveHint: false,
	})
	expect(byPath.get('ops.writeIdem')?.annotations).toEqual({
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: true,
	})
	expect(byPath.get('ops.destroyPlain')?.annotations).toEqual({
		readOnlyHint: false,
		destructiveHint: true,
	})
	expect(byPath.get('ops.destroyNonIdem')?.annotations).toEqual({
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: false,
	})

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
	expect(plainTool?.wrapOutput).toBe(false)
	expect(plainTool?.tool.inputSchema).not.toHaveProperty('$defs')
	expect(plainTool?.tool.outputSchema).not.toHaveProperty('$defs')

	const colliding = await manifestOf({
		notes: { all: { read_one: descriptor } },
		notes_all: { read: { one: descriptor } },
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

it('hashes canonical dotted paths and rejects malformed or overlapping paths while allowing previously-reserved segment names', async () => {
	const manifest = await manifestOf({
		ping: descriptor,
		catalog: descriptor,
		describeCommands: descriptor,
		notes: {
			admin: { read: descriptor },
			map: descriptor,
			dup: descriptor,
			'read-note': descriptor,
		},
	})
	expect(manifest.commands.map(({ path }) => path)).toEqual([
		'catalog',
		'describeCommands',
		'notes.admin.read',
		'notes.dup',
		'notes.map',
		'notes.read-note',
		'ping',
	])

	const copy = structuredClone(manifest)
	expect(projectCommandTools(copy).map(({ tool }) => tool.name)).toEqual([
		'catalog',
		'describeCommands',
		'notes_admin_read',
		'notes_dup',
		'notes_map',
		'notes_read-note',
		'ping',
	])

	const moved = await manifestOf({
		ping: descriptor,
		catalog: descriptor,
		describeCommands: descriptor,
		notes: {
			users: { read: descriptor },
			map: descriptor,
			dup: descriptor,
			'read-note': descriptor,
		},
	})
	expect(diffCommandManifests(copy, moved)).toEqual({
		compatible: false,
		changes: [
			{ path: 'notes.admin.read', kind: 'removed' },
			{ path: 'notes.users.read', kind: 'added' },
		],
	})

	const nested = manifest.commands.find(({ path }) => path === 'notes.admin.read')!
	const root = manifest.commands.find(({ path }) => path === 'ping')!

	await expect(
		readCommandManifest({ ...manifest, commands: [nested, { ...root, path: 'notes' }] }),
	).rejects.toThrow('also names a group')
	await expect(readCommandManifest({ ...manifest, commands: [nested, nested] })).rejects.toThrow(
		'Duplicate command member',
	)
	await expect(
		readCommandManifest({ ...manifest, commands: [{ ...root, path: '' }] }),
	).rejects.toThrow('nonempty dotted command path')
	for (const badPath of ['notes.read one', 'notes..read', '.notes', 'notes.', 'a/b']) {
		await expect(
			readCommandManifest({ ...manifest, commands: [{ ...root, path: badPath }] }),
		).rejects.toThrow('Invalid command path')
	}
})
