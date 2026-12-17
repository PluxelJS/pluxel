import * as nativeFs from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
	BasePlugin,
	PLUXEL_SPEC,
	Plugin,
	formatPluginNodeReference,
	type PluginInit,
} from '@pluxel/core'
import { Passthrough } from '@pluxel/core/fs'
import { MAX_DOCUMENT_BYTES } from '@pluxel/core/internal'
import * as v from 'valibot'
import { expect, test } from 'vitest'
import { plugin, createHost } from '../src/index'
import { createDocumentStorage } from '../tests/support/document-storage'

const BotConfig = v.object({ reply: v.optional(v.string()), cursor: v.optional(v.bigint()) })

@Plugin()
class Bot extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true, config: BotConfig } as const
	readonly config = this.$use.config(BotConfig)
	init(init: PluginInit) {
		init.onConfigUpdate(this.config, () => {})
	}
}

test('measure complete deployment preparation, startup and an acknowledged edit', async ({
	onTestFinished,
}) => {
	const count = 1000
	const active = Number(process.env.PLUXEL_BENCH_ACTIVE ?? 10)
	const padding = Number(process.env.PLUXEL_BENCH_FIELD_BYTES ?? 768)
	const text = ['version: 1', 'pluginNodes:']
	for (let i = 0; i < count; i++) {
		const node = formatPluginNodeReference(Bot.fork(String(i)).nodeAddress())
		text.push(
			`  '${node}':`,
			'    deploy: true',
			`    autoStart: ${i < active}`,
			'    config:',
			`      reply: '${'x'.repeat(padding)}'`,
			`      cursor: !bigint ${9007199254740993n + BigInt(i)}`,
		)
	}
	const storage = createDocumentStorage()
	const input = text.join('\n') + '\n'
	const directory = process.env.PLUXEL_BENCH_FS_DIR
	const prefix = directory && (await mkdtemp(join(directory, 'deployment-bench-')))
	const documentPath = prefix && join(prefix, 'services/host/deployment/pluxel.yaml')
	if (prefix && documentPath) {
		onTestFinished(() => rm(prefix, { recursive: true, force: true }))
		await mkdir(join(prefix, 'services/host/deployment'), { recursive: true })
		await writeFile(documentPath, input)
	} else {
		storage.documents.set('pluxel.yaml', input)
	}
	const bytes = Buffer.byteLength(input)
	expect(bytes).toBeLessThanOrEqual(MAX_DOCUMENT_BYTES)
	const baselineRss = process.memoryUsage.rss()
	const start = performance.now()
	await using host = await createHost({
		plugins: [plugin(Bot)],
		...(prefix
			? {
					coreConfig: {
						zenfs: {
							mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } },
							durableMounts: ['/'],
						},
					},
				}
			: { document: { storage: () => storage } }),
	})
	const prepared = performance.now()
	const report = await host.start()
	const ready = performance.now()
	expect(report.core.status).toBe('committed')
	const saveStart = performance.now()
	const saved = await host.config.patch(Bot.fork('0'), { set: { reply: 'updated' } })
	const end = performance.now()
	const rss = process.resourceUsage().maxRSS
	expect(saved).toMatchObject({ ok: true, application: 'applied' })
	const status = await host.status()
	expect(status.summary.running).toBe(active)
	expect(await host.config.get(Bot.fork('0'))).toMatchObject({
		managedInput: { reply: 'updated', cursor: 9007199254740993n },
	})
	const written = documentPath
		? await readFile(documentPath, 'utf8')
		: storage.documents.get('pluxel.yaml')!
	expect(written).toContain('reply: updated')
	expect(
		written.slice(written.indexOf('      cursor:')) === input.slice(input.indexOf('      cursor:')),
	).toBe(true)
	console.log(
		JSON.stringify({
			count,
			active,
			bytes,
			nodeVersion: process.version,
			storage: prefix ? 'node' : 'memory',
			prepareMs: prepared - start,
			startMs: ready - prepared,
			readyMs: ready - start,
			saveMs: end - saveStart,
			baselineRssMiB: baselineRss / (1024 * 1024),
			rssMiB: rss / 1024,
		}),
	)
}, 120000)
