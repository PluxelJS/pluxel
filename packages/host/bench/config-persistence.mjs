import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BasePlugin, PLUXEL_SPEC, Plugin, formatPluginNodeReference } from '@pluxel/core'
import { Passthrough } from '@pluxel/core/fs'
import {
	__setPluginConfig,
	__setPluginDefinition,
	PLUGIN_LOWERING_ABI_VERSION,
} from '@pluxel/core/toolchain'
import * as hostApi from '@pluxel/host'
import * as v from 'valibot'

const { createHost } = hostApi
const declarePlugin = (target, options) =>
	typeof hostApi.plugin === 'function'
		? hostApi.plugin(target, options)
		: { plugin: target, ...options }

const [mode, prefix, nodes, entries, shape = 'array'] = process.argv.slice(2)
assert.ok(mode === 'seed' || mode === 'measure')
assert.ok(shape === 'array' || shape === 'record')
const nodeCount = Number(nodes)
const entriesPerNode = Number(entries)
assert.ok(Number.isSafeInteger(nodeCount) && nodeCount > 0)
assert.ok(Number.isSafeInteger(entriesPerNode) && entriesPerNode > 0)

const schema = v.object({
	label: v.optional(v.string()),
	entries: v.optional(shape === 'record' ? v.record(v.string(), v.number()) : v.array(v.string())),
})
let applied
let starts = 0
class Configured extends BasePlugin {
	static [PLUXEL_SPEC] = { forkable: true, config: schema }
	init(init) {
		starts++
		applied = this.config
		init.onConfigUpdate(this.config, ({ desired }) => {
			applied = desired
		})
	}
}
Plugin()(Configured)
__setPluginDefinition(Configured, {
	abiVersion: PLUGIN_LOWERING_ABI_VERSION,
	kind: 'plugin',
	forkable: true,
	definition: { entry: { kind: 'package-root', packageName: 'bench' }, exportName: 'Configured' },
})
__setPluginConfig(Configured, {
	abiVersion: PLUGIN_LOWERING_ABI_VERSION,
	fieldName: 'config',
	schema,
})

const records = Array.from({ length: nodeCount }, (_node, index) => ({
	owner: index === 0 ? Configured.nodeAddress() : Configured.fork(String(index)).nodeAddress(),
	config: {
		entries:
			shape === 'record'
				? Object.fromEntries(
						Array.from({ length: entriesPerNode }, (_, entry) => [`key-${entry}`, entry]),
					)
				: Array.from({ length: entriesPerNode }, (_, entry) =>
						String(index * entriesPerNode + entry).padEnd(768, 'x'),
					),
		label: index === 0 ? 'bench-initial' : `peer-${index}`,
	},
}))
const [target, ...peers] = records
const updated = { ...target.config, label: 'bench-updated' }
const options = {
	plugins: [
		declarePlugin(Configured, {
			autoStart: true,
			forks: Object.fromEntries(peers.map(({ owner }) => [owner.forkId, { autoStart: false }])),
		}),
	],
	coreConfig: {
		zenfs: { mounts: { '/': { backend: Passthrough, fs, prefix } }, durableMounts: ['/'] },
	},
}

const deployment = join(prefix, 'services/host/deployment/pluxel.yaml')
const legacy = join(prefix, 'services/host/config/config.json')
function configFile() {
	const [file, ...other] = [deployment, legacy].filter((path) => fs.existsSync(path))
	assert.ok(file && other.length === 0, 'Expected exactly one persisted config document')
	return file
}

if (mode === 'seed') {
	// Let each revision create its actual file, then seed any additional records in a single write.
	{
		await using seed = await createHost(options)
		await seed.start()
		const saved = await seed.config.patch(target.owner, { set: target.config })
		assert.equal(saved.persistence.status, 'confirmed')
	}
	const file = configFile()
	if (peers.length > 0) {
		let text
		if (file === deployment) {
			const { stringifyConfigYaml } = await import('@pluxel/host/config-yaml')
			const pluginNodes = Object.fromEntries(
				records.map(({ owner, config }) => [formatPluginNodeReference(owner), { config }]),
			)
			text =
				'# hand-edited deployment\n' +
				(await stringifyConfigYaml({ version: 1, pluginNodes })) +
				'\n'
		} else {
			const { SuperJSON } = await import('superjson')
			// Independent addresses match the records a sequence of ordinary saves produces.
			text = SuperJSON.stringify({
				version: 4,
				plugins: records.map((record) => structuredClone(record)),
			})
		}
		await writeFile(file, text)
	}
} else {
	const file = configFile()
	const original = await readFile(file, 'utf8')
	let timing
	{
		const before = performance.now()
		await using host = await createHost(options)
		const prepared = performance.now()
		const report = await host.start()
		const ready = performance.now()
		assert.equal(report.core.status, 'committed')
		assert.equal(starts, 1)
		assert.deepEqual(applied, target.config)
		const saveStart = performance.now()
		const saved = await host.config.patch(target.owner, { set: { label: updated.label } })
		const saveMs = performance.now() - saveStart
		assert.equal(saved.application, 'applied')
		assert.equal(saved.persistence.status, 'confirmed')
		assert.deepEqual(applied, updated)
		const readStart = performance.now()
		const read = await host.config.get(target.owner)
		const readMs = performance.now() - readStart
		assert.equal(read.ok, true)
		assert.equal(read.sources.length, shape === 'record' ? entriesPerNode + 1 : 2)
		assert.deepEqual(read.shadowedPaths, [])
		timing = { prepareMs: prepared - before, readyMs: ready - before, saveMs, readMs }
	}
	if (file === deployment) {
		const written = await readFile(file, 'utf8')
		assert.ok(original.includes(target.config.label))
		assert.ok(
			written === original.replace(target.config.label, updated.label),
			'Unrelated YAML changed',
		)
	}
	// A fresh Host proves durable recovery beyond the first Host's receipt and listener.
	await using reopened = await createHost(options)
	const recovered = await reopened.start()
	assert.equal(recovered.core.status, 'committed')
	assert.equal(starts, 2)
	assert.deepEqual(applied, updated)
	for (const record of records) {
		const result = await reopened.config.get(record.owner)
		assert.equal(result.ok, true)
		assert.deepEqual(
			structuredClone(result.managedInput),
			record === target ? updated : record.config,
		)
	}
	console.log(JSON.stringify({ bytes: Buffer.byteLength(original), ...timing }))
}
