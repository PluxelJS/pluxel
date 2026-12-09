import { cp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createPluginSemanticsPlugin } from '@pluxel/rolldown/plugins'
import { Miniflare, type Request as WorkerRequest, Response as WorkerResponse } from 'miniflare'
import { build, type Plugin } from 'vite-plus'
import { expect, it } from 'vitest'
import { createWorkspace } from '../support/workspace'

it('drains event and stream writes to KV and shared D1 documents and restores them on a new root', async () => {
	await using workspace = await createWorkspace('cloudflare-state', ['core', 'host'])
	const { root } = workspace
	await writeFile(
		join(root, 'package.json'),
		'{"name":"cloudflare-state-fixture","private":true,"type":"module"}',
	)
	await cp(new URL('./fixtures/', import.meta.url), root, { recursive: true })
	const output = await build({
		configFile: false,
		root,
		logLevel: 'silent',
		oxc: { decorator: { legacy: true } },
		resolve: { conditions: ['@pluxel/source', 'workerd', 'worker', 'browser', 'production'] },
		plugins: [createPluginSemanticsPlugin({ root }).plugin as unknown as Plugin],
		build: {
			write: false,
			target: 'esnext',
			lib: { entry: join(root, 'durable.ts'), formats: ['es'] },
			rolldownOptions: { external: ['cloudflare:workers'], output: { codeSplitting: false } },
		},
	})
	const bundle = Array.isArray(output) ? output[0] : output
	if (!bundle || !('output' in bundle)) throw new Error('Expected a Worker bundle')
	const entry = bundle.output.find((chunk) => chunk.type === 'chunk' && chunk.isEntry)
	if (!entry || entry.type !== 'chunk') throw new Error('Expected the Worker entry')
	expect(entry.imports).toEqual(['cloudflare:workers'])
	expect(
		Object.keys(entry.modules).filter((id) =>
			/(?:node:|__vite-browser-external|\/@zenfs(?:\/|\+))/.test(id),
		),
	).toEqual([])

	const writes = new Map<string, () => Promise<void>>()
	const runtime = new Miniflare({
		host: '127.0.0.1',
		port: 0,
		workers: [
			{
				config: {
					name: 'cloudflare-state-fixture',
					compatibilityDate: '2026-11-03',
					compatibilityFlags: ['enable_request_signal', 'no_nodejs_compat', 'no_nodejs_compat_v2'],
					manifest: {
						mainModule: entry.fileName,
						modules: { [entry.fileName]: { type: 'esm', contents: entry.code } },
					},
					env: {
						KV: { type: 'kv', id: 'documents' },
						DB: { type: 'd1', id: 'documents' },
						WRITE_GATE: {
							type: 'fetcher',
							async handler(request: WorkerRequest) {
								const path = new URL(request.url).pathname
								if (path === '/d1/sibling/1') return new WorkerResponse('failed', { status: 503 })
								await writes.get(path)?.()
								return new WorkerResponse(null)
							},
						},
					},
				},
			},
		],
	})
	async function reply(path: string) {
		const response = await runtime.dispatchFetch(`http://worker.test${path}`)
		const text = await response.text()
		if (!response.ok) throw new Error(text)
		return JSON.parse(text) as { count: number; generation: string }
	}

	try {
		const db = await runtime.getD1Database('DB')
		await db
			.prepare(
				'CREATE TABLE pluxel_documents (namespace TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(namespace, key))',
			)
			.run()
		const kv = await runtime.getKVNamespace('KV')
		const initial = { kv: await reply('/kv/read'), d1: await reply('/d1/read') }
		for (const backend of ['kv', 'd1'] as const) {
			const entered = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			writes.set(`/${backend}/default/1`, () => {
				entered.resolve()
				return release.promise
			})
			let returned = false
			const action = backend === 'd1' ? 'increment-both' : 'increment'
			const response = reply(`/${backend}/${action}`).then((result) => {
				returned = true
				return result
			})
			try {
				await Promise.race([entered.promise, response])
				expect(returned).toBe(false)
			} finally {
				release.resolve()
			}
			expect(await response).toEqual({ ...initial[backend], count: 1 })

			const streaming = await reply(`/${backend}/stream`)
			expect(streaming).toEqual({ ...initial[backend], count: 2 })
			// Read the backing before retiring the root so shutdown cannot supply the missing write.
			const namespace = 'services/state/nodes'
			let snapshots: unknown[]
			if (backend === 'kv') {
				const listed = await kv.list({ prefix: namespace + '/' })
				snapshots = await Promise.all(listed.keys.map(({ name }) => kv.get(name)))
			} else {
				const queried = await db
					.prepare('SELECT body FROM pluxel_documents WHERE namespace = ?')
					.bind(namespace)
					.all<{ body: string }>()
				snapshots = queried.results.map(({ body }) => body)
			}
			expect(snapshots).toHaveLength(2)
			const counts = snapshots.map((text) => {
				if (typeof text !== 'string') throw new Error('Expected document text')
				return JSON.parse(text).state.count
			})
			expect(counts.sort()).toEqual([0, 2])
			const restored = await reply(`/${backend}/read?epoch=reopened`)
			expect(restored.count).toBe(2)
			expect(restored.generation).not.toBe(initial[backend].generation)
		}
	} finally {
		await runtime.dispose()
	}
}, 30_000)
