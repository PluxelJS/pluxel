import { BasePlugin, PLUXEL_SPEC, Plugin, formatPluginNodeReference } from '@pluxel/core'
import * as v from 'valibot'
import { expect, it } from 'vitest'
import { validateConfigRecord } from '@pluxel/core/services'
import { parseConfigYaml, stringifyConfigYaml } from '../../src/config-yaml'
import { plugin, createHost } from '../../src/index'
import { dumpDeploymentYaml, loadDeploymentYaml } from '../../src/deployment-yaml'
import { deploymentEntryRanges } from '../../src/deployment-edit'
import {
	DeploymentDocumentError,
	DeploymentFile,
	emptyDeploymentText,
	parseDeploymentDocument,
} from '../../src/deployment-document'
import { createDocumentStorage } from '../support/document-storage'

it.each([false, true])(
	'preserves large scalars and literal token text with flow=%s',
	async (flow) => {
		const data = {
			note: '"__pluxel_scalar_0__"',
			text: '段落\n'.repeat(70_000) + '"__pluxel_scalar_1__"',
			bytes: new Uint8Array(2 * 1024 * 1024).fill(61),
		}
		const rebuilt = parseConfigYaml(await dumpDeploymentYaml(data, flow))
		expect(rebuilt.note).toBe(data.note)
		expect(rebuilt.text).toBe(data.text)
		expect(Buffer.compare(rebuilt.bytes as Uint8Array, data.bytes)).toBe(0)
	},
)

it('preserves scalar kinds, collection key types, Blob and File bytes and metadata', async () => {
	const values = {
		string: '00123',
		integer: 1,
		big: 9007199254740993n,
		nil: undefined as undefined,
		empty: null as null,
		zero: -0,
		nan: NaN,
		pos: Infinity,
		day: '2026-12-01',
		at: new Date('2026-12-01T00:00:00.000Z'),
		regions: new Set([2, '2']),
		routes: new Map<unknown, unknown>([
			[1, 'east'],
			['1', 'west'],
		]),
		raw: new Uint8Array([4, 255]),
		blob: new Blob(['ab'], { type: 'text/plain' }),
		file: new File(['cd'], 'x.txt', { lastModified: 0, type: 'text/plain' }),
		multiline: '\na\n\n',
	}
	const text = await dumpDeploymentYaml(values)
	const copy = loadDeploymentYaml(text) as typeof values
	expect(copy).toEqual(values)
	expect(Object.is(copy.zero, -0)).toBe(true)
	expect(Object.hasOwn(copy, 'nil')).toBe(true)
	expect([...copy.routes]).toEqual([...values.routes])
	expect([...copy.regions]).toEqual([2, '2'])
	expect(await copy.blob.text()).toBe('ab')
	expect([copy.file.name, copy.file.lastModified, await copy.file.text()]).toEqual([
		'x.txt',
		0,
		'cd',
	])
})

it.each([
	[
		'v: !!omap [{ ? { x: 1, y: 2 } : a }, { ? { y: 2, x: 1 } : b }]',
		'Duplicate complex YAML collection key',
	],
	[
		'v: !!set { ? !blob {type: text/plain, bytes: !!binary aGs=} : null, ? !blob {type: text/plain, bytes: !!binary aGs=} : null }',
		'Duplicate complex YAML collection key',
	],
	['v: !unknown x', 'unknown scalar tag !<!unknown>'],
	['v: !bigint 1.2', 'cannot resolve a node with !<!bigint>'],
	['v: 9007199254740993', 'Unsafe YAML integer'],
	['v: !!timestamp 2025-02-29', 'timestamp> explicit tag'],
	['v: !!omap [{ 1: a }, { 1: b }]', 'Duplicate !!omap key'],
	['v: !!set { 1: 2 }', 'cannot resolve a set item'],
	['a: &a x\nb: *a', 'aliases exceeded maxAliases'],
	['1: x', 'YAML mappings require safe string keys'],
	['a: 1\na: 2', 'duplicated mapping key'],
	['a: 1\n---\nb: 2', 'expected a single document'],
])('rejects invalid YAML %s', (text, diagnostic) => {
	expect(() => loadDeploymentYaml(text)).toThrow(diagnostic)
})

it('limits text edits to the requested keys in block and flow mappings', async () => {
	const source =
		"version: 1\n# node intent\npluginNodes:\n  'package:demo::Bot':\n    config:\n      cursor: !bigint 9007199254740993 # next id\n      flags: { a: true, b: false } # modes\n      timeout: 3\n  'package:demo::Other': { config: {} } # other\n"
	const before = parseDeploymentDocument(source)
	const other = ['pluginNodes', 'package:demo::Other']
	expect(before.locate(other, true)).toEqual({ line: 9, column: 3 })
	const after = structuredClone(before.tree)
	const input = after.pluginNodes!['package:demo::Bot']!.config as Record<string, unknown>
	input.cursor = 2n
	input.flags = { b: true, c: false }
	delete input.timeout
	const edited = await before.edit(after)
	expect(edited.text).toBe(
		source
			.replace('!bigint 9007199254740993', '!bigint 2')
			.replace('a: true, b: false', 'b: true, c: false')
			.replace('      timeout: 3\n', ''),
	)
	expect(edited.locate(other, true)).toEqual({ line: 8, column: 3 })
	expect(before.locate(other, true)).toEqual({ line: 9, column: 3 })
})

it('edits first, middle and last block entries using the same source bytes as a located document', async () => {
	const refs = ['package:demo::First', 'package:demo::Middle', 'package:demo::Last']
	const blocks = refs.map((ref, index) =>
		[
			`  "${ref}":`,
			'    config:',
			'      label: old # retain',
			'      note: |',
			`        '${refs[(index + 1) % refs.length]}': text inside a scalar`,
			'      id: !bigint 42',
			`    # comment ${index}`,
			'',
		].join('\r\n'),
	)
	for (const tail of ['', 'policy: {} # retained\r\n']) {
		const text = '\uFEFFversion: 1\r\npluginNodes:\r\n' + blocks.join('') + tail
		for (const [index, ref] of refs.entries()) {
			const [, node] = deploymentEntryRanges(text, ['pluginNodes', ref])
			expect(node && text.slice(node.start, node.end)).toBe(blocks[index])
			const document = parseDeploymentDocument(text)
			const next = structuredClone(document.tree)
			const config = next.pluginNodes![ref]!.config as Record<string, unknown>
			config.label = 'changed'
			const expected = text.replace(
				blocks[index]!,
				blocks[index]!.replace('label: old', 'label: changed'),
			)
			await expect(document.edit(next, ref)).resolves.toMatchObject({ text: expected })
			document.locate(['pluginNodes', ref])
			await expect(document.edit(next, ref)).resolves.toMatchObject({ text: expected })
		}
	}
})

it('bounds first, middle and last config field edits by YAML keys in a single-node document', async () => {
	const ref = 'package:demo::Bot'
	const label = '      "la\\u0062el": !bigint 42 # keep\n'
	const siblings = ['      note: |-\n        label: decoy\n', '      blob: !!binary YWI= # peer\n']
	for (const [index, tail] of ['', 'policy: {} # retained\n', ''].entries()) {
		const fields = [...siblings]
		fields.splice(index, 0, label)
		const text = `version: 1\npluginNodes:\n  '${ref}':\n    config:\n${fields.join('')}${tail}`
		const [, , , field] = deploymentEntryRanges(text, ['pluginNodes', ref, 'config', 'label'])
		expect(field && text.slice(field.start, field.end)).toBe(label)
		const document = parseDeploymentDocument(text)
		const next = structuredClone(document.tree)
		const config = next.pluginNodes![ref]!.config as Record<string, unknown>
		config.label = 47n
		const expected = text.replace('!bigint 42', '!bigint 47')
		await expect(document.edit(next, ref)).resolves.toMatchObject({ text: expected })
		document.locate(['pluginNodes', ref])
		await expect(document.edit(next, ref)).resolves.toMatchObject({ text: expected })
	}
})

it('uses the whole document line ending when editing a node with different line endings', async () => {
	const ref = 'package:demo::A'
	const text = `version: 1\r\npluginNodes:\n  '${ref}':\n    config:\n      label: old # keep\n  'package:demo::B': {}\n`
	const document = parseDeploymentDocument(text)
	const next = structuredClone(document.tree)
	const config = next.pluginNodes![ref]!.config as Record<string, unknown>
	config.label = 'changed'
	config.extra = true
	const expected = text.replace(
		'label: old # keep\n',
		'label: changed # keep\r\n      extra: true\r\n',
	)
	await expect(document.edit(next, ref)).resolves.toMatchObject({ text: expected })
	document.locate(['pluginNodes', ref])
	await expect(document.edit(next, ref)).resolves.toMatchObject({ text: expected })
})

it('replaces only the inline scalar token and preserves quoted keys, padding and comments', async () => {
	const ref = 'package:demo::Bot'
	for (const [old, value] of [
		['old', '中 🐟'],
		['"old"', 'true'],
		["'quoted ''value'''", 19n],
		["''", 'one\ntwo'],
	] as const) {
		const prefix = `\uFEFFversion: 1\r\npluginNodes:\r\n  '${ref}':\r\n    config:\r\n      "la\\u0062el":\t`
		const suffix = ' \t# 保留\r\n      peer: !!binary YWI= # keep\r\n'
		const doc = parseDeploymentDocument(prefix + old + suffix)
		const next = structuredClone(doc.tree)
		const config = next.pluginNodes![ref]!.config as Record<string, unknown>
		config.label = value
		const expected = prefix + (await dumpDeploymentYaml(value)) + suffix
		await expect(doc.edit(next, ref)).resolves.toMatchObject({ text: expected })
		doc.locate(['pluginNodes', ref, 'config', 'label'])
		await expect(doc.edit(next, ref)).resolves.toMatchObject({ text: expected })
	}
})

it('uses full editing rules for scalar line endings and trailing whitespace', async () => {
	const ref = 'package:demo::Bot'
	const source = `version: 1\r\npluginNodes:\n  '${ref}':\n    config:\n      label: old   \n`
	const doc = parseDeploymentDocument(source)
	const next = { version: 1 as const, pluginNodes: { [ref]: { config: { label: 'new' } } } }
	const expected = source.replace('old   \n', 'new\r\n')
	await expect(doc.edit(next, ref)).resolves.toMatchObject({ text: expected })
	doc.locate(['version'])
	await expect(doc.edit(next, ref)).resolves.toMatchObject({ text: expected })
})

it('builds the first fields from the version seed in the same order as a located edit', async () => {
	const next = {
		policy: { startTimeoutMs: 50 },
		pluginNodes: { 'package:demo::A': { config: { label: '中 🐟', id: 12n } } },
		version: 1 as const,
	}
	for (const seed of [emptyDeploymentText, '# operator\nversion: 1\n', '\uFEFFversion: 1\r\n']) {
		const doc = parseDeploymentDocument(seed)
		const fresh = await doc.edit(next)
		doc.locate(['version'])
		const located = await doc.edit(next)
		expect(located.text).toBe(fresh.text)
		expect(fresh.text.startsWith(seed)).toBe(true)
		expect(fresh.tree).toEqual(next)
	}
})

it.each([2, 3])(
	'detects an external first creation on storage read %i before writing',
	async (conflictAt) => {
		const disk = createDocumentStorage()
		let reads = 0,
			writes = 0
		const external = '# 已部署\nversion: 1\n'
		const file = new DeploymentFile({
			...disk,
			async getText(key) {
				if (++reads === conflictAt) await disk.put(key, external)
				return disk.getText(key)
			},
			async put(key, value) {
				writes++
				await disk.put(key, value)
			},
		})
		await file.loaded()
		await expect(file.writeConfig(Deployed.nodeAddress(), { id: 3n })).rejects.toMatchObject({
			code: 'revision_conflict',
		})
		expect(writes).toBe(0)
		expect(await disk.getText('pluxel.yaml')).toBe(external)
	},
)

it('restores the confirmed revision when an externally pending policy reverts', async () => {
	const disk = createDocumentStorage()
	await disk.put('pluxel.yaml', emptyDeploymentText)
	const file = new DeploymentFile(disk)
	await file.loaded()
	const original = file.observation.revision!
	await disk.put('pluxel.yaml', emptyDeploymentText + 'policy: { startTimeoutMs: 100 }\n')
	expect(await file.readExternal()).toBeUndefined()
	const pending = file.observation.revision!
	expect(pending).not.toBe(original)
	await disk.put('pluxel.yaml', emptyDeploymentText)
	await expect(file.readExternal(true, pending)).rejects.toMatchObject({
		code: 'revision_conflict',
		revision: original,
	})
	expect(file.observation).toEqual({ state: 'confirmed', revision: original })
	await expect(file.readExternal(true, original)).resolves.toBeUndefined()
})

it.each([
	"  ? 'package:demo::Bot'\n  :\n    config: { label: old }",
	"  'package:demo::Bot': { config: { label: old } }",
	"  &slot 'package:demo::Bot':\n    config: { label: old }",
	"  'package:demo::Bot': !!map\n    config: { label: old }",
])(
	'retains full-document editing for entries with context-sensitive syntax (%s)',
	async (entry) => {
		const ref = 'package:demo::Bot'
		const text = `version: 1\npluginNodes:\n${entry}\n  'package:demo::Other': {} # keep\n`
		const [, node] = deploymentEntryRanges(text, ['pluginNodes', ref])
		expect(node?.block).not.toBe(true)
		const document = parseDeploymentDocument(text)
		const next = structuredClone(document.tree)
		const config = next.pluginNodes![ref]!.config as Record<string, unknown>
		config.label = 'changed'
		await expect(document.edit(next, ref)).resolves.toMatchObject({
			text: text.replace('label: old', 'label: changed'),
		})
	},
)

it.each([
	'    config: { label: old, sibling: other }',
	'    config: !!map\n      label: old\n      sibling: other',
	'    config:\n      ? label\n      : old\n      sibling: other',
	'    config:\n      label: old\n      ? sibling\n      : other',
])('falls back when field boundaries require more YAML context (%s)', async (entry) => {
	const ref = 'package:demo::Bot'
	const text = `version: 1\npluginNodes:\n  '${ref}':\n${entry} # peer\n`
	const [, , , leaf] = deploymentEntryRanges(text, ['pluginNodes', ref, 'config', 'label'])
	expect(leaf).toBeUndefined()
	const document = parseDeploymentDocument(text)
	const next = structuredClone(document.tree)
	const config = next.pluginNodes![ref]!.config as Record<string, unknown>
	config.label = 'changed'
	await expect(document.edit(next, ref)).resolves.toMatchObject({
		text: text.replace('old', 'changed'),
	})
})

it('verifies the whole candidate when a node hint accompanies a policy change', async () => {
	const ref = 'package:demo::Bot'
	const text = `version: 1\npluginNodes:\n  '${ref}':\n    config: { label: old }\n  'package:demo::Other': {} # keep\npolicy: { startTimeoutMs: 10 }\n`
	const document = parseDeploymentDocument(text)
	const next = structuredClone(document.tree)
	const config = next.pluginNodes![ref]!.config as Record<string, unknown>
	config.label = 'changed'
	next.policy!.startTimeoutMs = 20
	const draft = await document.edit(next, ref)
	expect(draft.text).toBe(
		text
			.replace('label: old', 'label: changed')
			.replace('startTimeoutMs: 10', 'startTimeoutMs: 20'),
	)
})

const deployedSchema = v.object({ id: v.bigint() })

@Plugin()
class Deployed extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true, config: deployedSchema } as const
	config = this.$use.config(deployedSchema)
}
it('validates and saves fork configuration with deployment intent in one commit', async () => {
	const disk = createDocumentStorage()
	let writes = 0
	const store = {
		...disk,
		async put(name: string, text: string) {
			writes++
			await disk.put(name, text)
		},
	}
	await using host = await createHost({
		plugins: [plugin(Deployed)],
		document: { storage: () => store },
	})
	await host.start()
	const node = Deployed.fork('tenant').nodeAddress()
	expect(await host.forks.ensure(node, { config: { id: 2 } })).toMatchObject({
		ok: false,
		code: 'invalid_config',
	})
	expect(writes).toBe(0)
	expect(await host.forks.ensure(node, { config: { id: 2n }, autoStart: true })).toMatchObject({
		ok: true,
		status: 'deferred',
	})
	expect(writes).toBe(1)
	const doc = parseDeploymentDocument((await disk.getText('pluxel.yaml'))!)
	expect(doc.tree.pluginNodes![formatPluginNodeReference(node)]).toEqual({
		config: { id: 2n },
		deploy: true,
		autoStart: true,
	})
	await host.startNode(node)
	expect(await host.config.get(node)).toMatchObject({ config: { id: 2n }, application: 'applied' })
	expect(await host.forks.ensure(node, { config: { id: 2n } })).toMatchObject({ ok: true })
	expect(writes).toBe(1)
})

it('holds a mixed file change until explicit adoption and reports rejected source locations', async () => {
	const disk = createDocumentStorage()
	let changed: (() => void) | undefined
	const storage = {
		...disk,
		subscribe(listener: () => void) {
			changed = listener
			return () => {
				changed = undefined
			}
		},
	}
	const node = Deployed.nodeAddress(),
		ref = formatPluginNodeReference(node)
	await disk.put(
		'pluxel.yaml',
		`version: 1\npluginNodes:\n  '${ref}':\n    config: { id: !bigint 1 }\n`,
	)
	await using host = await createHost({
		plugins: [plugin(Deployed)],
		document: { storage: () => storage },
	})
	await host.start()
	const before = await host.config.get(node)
	if (before.ok === false) throw new Error(before.message)
	const mixed = `version: 1\npluginNodes:\n  '${ref}':\n    autoStart: true\n    config: { id: !bigint 2 }\n`
	await disk.put('pluxel.yaml', mixed)
	changed!()
	await expect.poll(() => host.deployment.status().document.state).toBe('pending-policy')
	expect(await host.config.get(node)).toMatchObject({
		config: { id: 1n },
		managedRevision: before.managedRevision,
	})
	const pending = await host.deployment.previewPendingDeployment()
	expect(pending).toMatchObject({
		policy: ['autoStart'],
		policyChanges: [{ path: ['pluginNodes', ref, 'autoStart'], after: true }],
		configs: [{ owner: node, change: 'changed', paths: [['id']] }],
	})
	expect(pending?.policyChanges[0]).not.toHaveProperty('before')
	expect(JSON.stringify(pending)).not.toContain('!bigint')
	await disk.put('pluxel.yaml', mixed + '# revised after preview\n')
	await expect(host.deployment.reload({ expectedRevision: pending!.revision })).rejects.toThrow(
		'changed',
	)
	await disk.put('pluxel.yaml', mixed)
	expect(await host.deployment.reload({ expectedRevision: pending!.revision })).toMatchObject({
		document: { state: 'confirmed' },
		policyChanged: true,
		changedNodes: [node],
		applications: [{ owner: node, application: 'deferred' }],
	})
	const { statuses } = await host.status()
	expect(statuses).toMatchObject([{ address: node, autoStart: true, lifecycleState: 'stopped' }])
	await host.startNode(node)
	expect(await host.config.get(node)).toMatchObject({
		config: { id: 2n },
		application: 'applied',
	})
	expect(await disk.getText('pluxel.yaml')).toBe(mixed)
	await disk.put('pluxel.yaml', mixed.replace('!bigint 2', 'oops'))
	changed!()
	await expect
		.poll(() => host.deployment.status().document)
		.toMatchObject({ state: 'rejected', error: expect.stringContaining('pluxel.yaml:5:') })
	expect(await host.config.get(node)).toMatchObject({ config: { id: 2n } })
})

it('preserves block-scalar header comments, CRLF and equivalent untouched attachment source', async () => {
	const disk = createDocumentStorage()
	const node = Deployed.nodeAddress()
	const ref = formatPluginNodeReference(node)
	const source = [
		'version: 1',
		'pluginNodes:',
		`  '${ref}':`,
		'    config:',
		'      reply: |-  # wording for operators',
		'        previous',
		'        text',
		'      icon: !blob { bytes: !!binary YWI=, type: text/plain } # retain spelling',
		'',
	].join('\r\n')
	await disk.put('pluxel.yaml', source)
	const file = new DeploymentFile(disk)
	await file.loaded()
	await file.writeConfig(node, { reply: 'updated', icon: new Blob(['ab'], { type: 'text/plain' }) })
	expect(await disk.getText('pluxel.yaml')).toBe(
		source.replace(
			'|-  # wording for operators\r\n        previous\r\n        text',
			'updated  # wording for operators',
		),
	)
})

it('keeps unrelated empty intent blocks and their comments when changing policy', async () => {
	const disk = createDocumentStorage()
	const node = Deployed.nodeAddress()
	const ref = formatPluginNodeReference(node)
	const source = `version: 1\npolicy: {} # retained\npluginNodes:\n  'package:demo::Empty': {} # reserved\n  'package:demo::Other': { dependencyOverrides: {} } # pending\n  '${ref}': { autoStart: false }\n`
	await disk.put('pluxel.yaml', source)
	const file = new DeploymentFile(disk)
	await file.loaded()
	await file.writePolicy({ autoStart: [{ node, autoStart: true }] })
	expect(await disk.getText('pluxel.yaml')).toBe(
		source.replace('autoStart: false', 'autoStart: true'),
	)
})

it.each([
	['!!timestamp 2025-02-29', 'yaml'],
	['!strangetag oops', 'yaml'],
	['9007199254740993', 'yaml'],
	['!blob {type: text/plain, bytes: wrong}', 'yaml'],
])('locates failing tagged or exceptional values for %s', (invalid, stage) => {
	const ref = 'package:demo::Bot'
	const source = `version: 1\npluginNodes:\n  '${ref}':\n    config:\n      route:\n        cursor: ${invalid}\n`
	let error: unknown
	try {
		parseDeploymentDocument(source)
	} catch (cause) {
		error = cause
	}
	expect(error).toBeInstanceOf(DeploymentDocumentError)
	expect(error).toMatchObject({
		stage,
		path: ['pluginNodes', ref, 'config', 'route', 'cursor'],
		location: { line: 6 },
	})
})

it('runs the Valibot input and output contracts after reading sparse tagged fields', async () => {
	const schema = v.objectAsync({
		exact: v.exactOptional(v.string()),
		present: v.undefinedable(v.string()),
		nullable: v.nullable(v.string()),
		route: v.map(v.union([v.string(), v.number()]), v.string()),
		created: v.pipeAsync(
			v.string(),
			v.checkAsync(async (value) => value.endsWith('Z')),
			v.toDate(),
		),
		retries: v.fallback(v.number(), 3),
	})
	const source =
		"present: !undefined\nnullable: null\nroute: !!omap [{ 1: east }, { '1': west }]\ncreated: '2026-12-01T00:00:00Z'\nretries: invalid\n"
	const text = await stringifyConfigYaml(parseConfigYaml(source))
	const input = parseConfigYaml(text)
	expect(Object.hasOwn(input, 'exact')).toBe(false)
	expect(Object.hasOwn(input, 'present')).toBe(true)
	expect(input.retries).toBe('invalid')
	const checked = await validateConfigRecord(schema, input)
	expect(checked).toMatchObject({
		ok: true,
		output: {
			created: new Date('2026-12-01T00:00:00Z'),
			retries: 3,
			route: new Map<unknown, string>([
				[1, 'east'],
				['1', 'west'],
			]),
		},
	})
	expect(
		await validateConfigRecord(schema, parseConfigYaml(source + 'exact: !undefined\n')),
	).toMatchObject({ ok: false })
})

it('rejects behavioral values, hidden properties and cycles before writing an editor buffer', async () => {
	const cyclic: Record<string, unknown> = {}
	cyclic.self = cyclic
	for (const value of [() => 1, Promise.resolve(1), Symbol('symbol'), cyclic])
		await expect(stringifyConfigYaml({ value })).rejects.toThrow(/Config(Service| output| at)/)
	const record = Object.defineProperty({}, 'getter', {
		enumerable: true,
		get() {
			throw new Error('accessor was invoked')
		},
	})
	await expect(stringifyConfigYaml(record)).rejects.toThrow('enumerable data property')
})

it('checks portable Valibot schema families with their native reconstructed input', async () => {
	const cases: readonly [v.GenericSchema, unknown][] = [
		[v.string(), '1'],
		[v.boolean(), false],
		[v.number(), -0],
		[v.nan(), NaN],
		[v.null(), null],
		[v.bigint(), 1n],
		[v.undefined(), undefined],
		[v.void(), undefined],
		[v.literal('east'), 'east'],
		[v.enum({ East: 'east' }), 'east'],
		[v.picklist(['east']), 'east'],
		[v.array(v.number()), [2]],
		[v.tuple([v.string()]), ['x']],
		[v.strictTuple([v.string()]), ['x']],
		[v.looseTuple([v.string()]), ['x', false]],
		[v.tupleWithRest([v.string()], v.boolean()), ['x', false]],
		[v.object({ known: v.string() }), { known: 'yes', extra: 'retained raw' }],
		[v.strictObject({ known: v.string() }), { known: 'yes' }],
		[v.looseObject({}), { extra: 'yes' }],
		[v.objectWithRest({}, v.number()), { more: 3 }],
		[v.record(v.string(), v.bigint()), { '1': 2n }],
		[v.date(), new Date(0)],
		[v.map(v.number(), v.string()), new Map([[1, 'x']])],
		[v.set(v.bigint()), new Set([3n, 1n])],
		[v.blob(), new Blob(['x'])],
		[v.file(), new File(['x'], 'a.txt', { lastModified: 0 })],
		[v.optional(v.string()), undefined],
		[v.nullish(v.string()), null],
		[v.nonOptional(v.optional(v.string())), 'x'],
		[v.nonNullable(v.nullable(v.number())), 0],
		[v.nonNullish(v.nullish(v.boolean())), false],
		[v.variant('type', [v.object({ type: v.literal('one') })]), { type: 'one' }],
		[v.intersect([v.object({ a: v.number() }), v.object({ b: v.bigint() })]), { a: 1, b: 2n }],
		[v.lazy(() => v.array(v.string())), ['child']],
		[v.any(), new Set([1])],
		[v.unknown(), 2n],
		[v.custom((value) => value instanceof Date), new Date(0)],
		[v.instance(Uint8Array), Uint8Array.of(1, 2)],
	]
	for (const [schema, value] of cases) {
		const restored = parseConfigYaml(await stringifyConfigYaml({ value }))
		const result = await validateConfigRecord(v.object({ value: schema }), restored)
		expect(result.ok === false ? result.errors : schema.type).toBe(schema.type)
	}
	for (const schema of [v.function(), v.promise(), v.symbol(), v.never()]) {
		const result = await validateConfigRecord(
			v.object({ value: schema }),
			parseConfigYaml('value: text'),
		)
		expect(result.ok ? schema.type : 'rejected').toBe('rejected')
	}
	const output = await validateConfigRecord(
		v.object({
			value: v.pipe(
				v.string(),
				v.transform(() => new URL('https://example.com/')),
			),
		}),
		{ value: 'x' },
	)
	expect(output).toMatchObject({ ok: false })
})

it('reports a measured UTF-8 size or a safe lower bound for over-budget documents', () => {
	for (const [text, measurement] of [
		['a'.repeat(8_388_609), 'at least 8388609'],
		['中'.repeat(2_796_203), '8388609'],
	] as const) {
		expect(() => parseDeploymentDocument(text)).toThrow(
			expect.objectContaining({
				name: 'YamlDocumentSizeError',
				code: 'yaml_document_too_large',
				message: `pluxel.yaml is ${measurement} UTF-8 bytes; limit is 8388608`,
			}),
		)
		expect(() => parseConfigYaml(text)).toThrow(
			expect.objectContaining({
				name: 'YamlDocumentSizeError',
				code: 'yaml_document_too_large',
				message: 'YAML exceeds the 8388608-byte document limit',
			}),
		)
	}
})

it('locates prohibited merge keys at the specific nested mapping', () => {
	const source =
		"version: 1\npluginNodes:\n  'package:demo::Bot':\n    config:\n      safe: yes\n      <<: { a: 1 }\n"
	let issue: unknown
	try {
		parseDeploymentDocument(source)
	} catch (error) {
		issue = error
	}
	expect(issue).toMatchObject({
		stage: 'yaml',
		path: ['pluginNodes', 'package:demo::Bot', 'config', '<<'],
		location: { line: 6 },
	})
})

it('locates an unknown tag on a later sequence element and invalid global policy fields', () => {
	const source =
		"version: 1\npluginNodes:\n  'package:demo::Bot':\n    config:\n      items:\n        - ok\n        - !bad wrong\n"
	for (const [text, path, line] of [
		[source, ['pluginNodes', 'package:demo::Bot', 'config', 'items', 1], 7],
		['version: 1\npolicy:\n  startTimeoutMs: -1\n', ['policy', 'startTimeoutMs'], 3],
	] as const) {
		let issue: unknown
		try {
			parseDeploymentDocument(text)
		} catch (error) {
			issue = error
		}
		expect(issue).toMatchObject({ path, location: { line } })
	}
})

it('edits indentless sequences, empty and implicit values, and flow tail commas without touching adjacent nodes', async () => {
	const disk = createDocumentStorage()
	const node = Deployed.nodeAddress()
	const ref = formatPluginNodeReference(node)
	const unchanged = [
		"  'package:demo::Other':",
		'    config:',
		'      reference: |1',
		`       '${ref}': literal text`,
		'',
	].join('\n')
	const source =
		'version: 1\npluginNodes:\n' +
		unchanged +
		[
			`  "${ref}":`,
			'    config:',
			'      items:',
			'      - 1',
			'      - 2',
			'      a: # retain null note',
			'      b: !undefined # retain undefined note',
			'      flow: { x: 1, }',
			'      single: { old, }',
			'      inline: { missing }',
			'      empty: {} # retain mapping note',
			'',
		].join('\n')
	await disk.put('pluxel.yaml', source)
	const file = new DeploymentFile(disk)
	await file.loaded()
	const config = {
		items: 3,
		a: 42,
		b: 42,
		flow: { x: 1, y: 2 },
		single: { replacement: 2 },
		inline: { missing: 2 },
		empty: { nested: [1, 2] },
	}
	await file.writeConfig(node, config)
	const edited = (await disk.getText('pluxel.yaml'))!
	expect(
		parseDeploymentDocument(edited).records.find(
			({ owner }) => formatPluginNodeReference(owner) === ref,
		)?.config,
	).toEqual(config)
	expect(edited).toContain(unchanged)
	expect(edited).toContain('items: 3\n')
	expect(edited).toContain('a: 42 # retain null note')
	expect(edited).toContain('b: 42 # retain undefined note')
	expect(edited).toContain('empty: # retain mapping note\n        nested:\n')
})

it('freezes editor input and rejects noncanonical tags before editing', () => {
	const config = parseConfigYaml('value: {children: [one, two]}')
	expect(Object.isFrozen(config)).toBe(true)
	expect(Object.isFrozen((config.value as { children: string[] }).children)).toBe(true)
	expect(() => parseConfigYaml('n: !bigint -0')).toThrow('cannot resolve')
	expect(() => parseConfigYaml('a'.repeat(8 * 1024 * 1024 + 1))).toThrow('document limit')
})
