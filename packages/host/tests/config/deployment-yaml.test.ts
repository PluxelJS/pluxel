import { BasePlugin, Plugin, formatPluginNodeReference } from '@pluxel/core'
import * as v from 'valibot'
import { expect, it } from 'vitest'
import { createHost } from '../../src/index'
import { dumpDeploymentYaml, loadDeploymentYaml } from '../../src/deployment-yaml'
import { editDeploymentText } from '../../src/deployment-edit'
import { parseDeploymentDocument } from '../../src/deployment-document'
import { createDocumentStorage } from '../support/document-storage'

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
	const before = parseDeploymentDocument(source).tree
	const after = structuredClone(before)
	const input = after.pluginNodes!['package:demo::Bot']!.config as Record<string, unknown>
	input.cursor = 2n
	input.flags = { b: true, c: false }
	delete input.timeout
	expect(await editDeploymentText(source, before, after)).toBe(
		source
			.replace('!bigint 9007199254740993', '!bigint 2')
			.replace('a: true, b: false', 'b: true, c: false')
			.replace('      timeout: 3\n', ''),
	)
})

@Plugin({ forkable: true })
class Deployed extends BasePlugin {
	config = this.configs.use(v.object({ id: v.bigint() }))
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
		plugins: [{ plugin: Deployed }],
		document: { storage: () => store },
	})
	const node = Deployed.nodeAddress('tenant')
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
		plugins: [{ plugin: Deployed }],
		document: { storage: () => storage },
	})
	const before = await host.config.get(node)
	if (before.ok === false) throw new Error(before.message)
	const mixed = `version: 1\npluginNodes:\n  '${ref}':\n    autoStart: true\n    config: { id: !bigint 2 }\n`
	await disk.put('pluxel.yaml', mixed)
	changed!()
	await expect.poll(() => host.config.status().document.state).toBe('pending-policy')
	expect(await host.config.get(node)).toMatchObject({
		config: { id: 1n },
		managedRevision: before.managedRevision,
	})
	expect(await host.config.reload()).toMatchObject({ document: { state: 'confirmed' } })
	expect(await host.config.get(node)).toMatchObject({ config: { id: 2n } })
	expect(await disk.getText('pluxel.yaml')).toBe(mixed)
	await disk.put('pluxel.yaml', mixed.replace('!bigint 2', 'oops'))
	changed!()
	await expect
		.poll(() => host.config.status().document)
		.toMatchObject({ state: 'rejected', error: expect.stringContaining('pluxel.yaml:5:') })
	expect(await host.config.get(node)).toMatchObject({ config: { id: 2n } })
})
