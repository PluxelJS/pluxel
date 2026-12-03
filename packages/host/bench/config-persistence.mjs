import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BasePlugin, Plugin } from '@pluxel/core'
import { Passthrough } from '@pluxel/core/fs'
import {
	__setPluginConfig,
	__setPluginDefinition,
	PLUGIN_LOWERING_ABI_VERSION,
} from '@pluxel/core/toolchain'
import { createHost } from '@pluxel/host'
import * as v from 'valibot'

const schema = v.object({
	label: v.optional(v.string()),
	entries: v.optional(v.array(v.string())),
})
let applied
// oxlint-disable-next-line pluxel/plugin-base-class-requires-plugin-registration -- Plain Node runs the same lowered fixture against both built revisions.
class Configured extends BasePlugin {
	init() {
		applied = this.config
		this.configs.onUpdate(this.config, ({ desired }) => {
			applied = desired
		})
	}
}
Plugin()(Configured)
__setPluginDefinition(Configured, {
	abiVersion: PLUGIN_LOWERING_ABI_VERSION,
	kind: 'plugin',
	definition: { entry: { kind: 'package-root', packageName: 'bench' }, exportName: 'Configured' },
})
__setPluginConfig(Configured, {
	abiVersion: PLUGIN_LOWERING_ABI_VERSION,
	fieldName: 'config',
	schema,
})

const prefix = await mkdtemp(join(tmpdir(), 'pluxel-config-bench-'))
const options = {
	plugins: [{ plugin: Configured, autoStart: true }],
	coreConfig: {
		zenfs: { mounts: { '/': { backend: Passthrough, fs, prefix } }, durableMounts: ['/'] },
	},
}
const node = Configured.nodeAddress()
const entries = Array.from({ length: 1_000 }, (_, i) => String(i).padEnd(768, 'x'))
try {
	// Each revision writes its own on-disk format through the production API.
	{
		await using seed = await createHost(options)
		const saved = await seed.config.patch(node, { set: { entries, label: 'initial' } })
		assert.equal(saved.persistence.status, 'confirmed')
	}
	const before = performance.now()
	await using host = await createHost(options)
	const prepared = performance.now()
	const report = await host.start()
	const ready = performance.now()
	assert.equal(report.core.status, 'committed')
	assert.deepEqual(applied, { entries, label: 'initial' })
	const saveStart = performance.now()
	const saved = await host.config.patch(node, { set: { label: 'updated' } })
	const saveMs = performance.now() - saveStart
	assert.equal(saved.application, 'applied')
	assert.equal(saved.persistence.status, 'confirmed')
	assert.deepEqual(applied, { entries, label: 'updated' })
	console.log(JSON.stringify({ prepareMs: prepared - before, readyMs: ready - before, saveMs }))
} finally {
	await rm(prefix, { recursive: true, force: true })
}
