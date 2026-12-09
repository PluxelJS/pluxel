import { env } from 'cloudflare:workers'
import { BasePlugin, Plugin } from '@pluxel/core'
import type { Store } from '@pluxel/core/store'
import {
	defineHostApplication,
	createWorkerHost,
	plugin,
	type WorkerHostOptions,
} from '@pluxel/host/cloudflare'

function kv(): NonNullable<WorkerHostOptions['documents']> {
	return {
		documentRetention: () => 'declared-durable',
		documents(directory) {
			const keyFor = (key: string) => `${directory}/${key}`
			const getText = async (key: string) => (await env.KV.get(keyFor(key))) ?? undefined
			return {
				getText,
				async put(key, body) {
					await gate('kv', body)
					await env.KV.put(keyFor(key), body)
				},
				async stat(key) {
					return (await getText(key)) === undefined ? undefined : {}
				},
			}
		},
	}
}

function d1(): NonNullable<WorkerHostOptions['documents']> {
	return {
		documentRetention: () => 'declared-durable',
		documents(directory) {
			const getText = async (key: string) =>
				(await env.DB.prepare('SELECT body FROM pluxel_documents WHERE namespace = ? AND key = ?')
					.bind(directory, key)
					.first<string>('body')) ?? undefined
			return {
				getText,
				async put(key, body) {
					await gate('d1', body)
					await env.DB.prepare(
						'INSERT INTO pluxel_documents(namespace, key, body) VALUES (?, ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET body = excluded.body',
					)
						.bind(directory, key, body)
						.run()
				},
				async stat(key) {
					return (await getText(key)) === undefined ? undefined : {}
				},
			}
		},
	}
}

async function gate(backend: string, body: string) {
	const { identity, state } = JSON.parse(body)
	if (!state?.count) return
	const key = identity.node.forkId ?? 'default'
	const response = await env.WRITE_GATE.fetch(
		new Request(`https://gate.test/${backend}/${key}/${state.count}`),
	)
	await response.text()
	if (!response.ok) throw new Error('Fixture backend rejected this snapshot')
}

@Plugin({ forkable: true })
class Counter extends BasePlugin {
	private store!: Store<{ count: number }>
	private readonly generation = crypto.randomUUID()

	protected override async init() {
		this.store = await this.ctx.state.open({ count: 0 }, { durable: true })
	}

	increment() {
		this.store.setState(({ count }) => ({ count: count + 1 }))
	}

	read() {
		return { count: this.store.state.count, generation: this.generation }
	}
}

const app = defineHostApplication(() => ({
	plugins: [plugin(Counter, { autoStart: true, forks: { sibling: { autoStart: true } } })],
	document: false,
	coreConfig: { state: { maxSnapshotBytes: 64 * 1024 } },
}))
const workers = {
	kv: createWorkerHost(app, { documents: kv() }),
	d1: createWorkerHost(app, { documents: d1() }),
}

export default {
	fetch(request: Request, _env: unknown, ctx: { waitUntil(promise: Promise<unknown>): void }) {
		const url = new URL(request.url)
		const [, backend, action] = url.pathname.split('/')
		if (backend !== 'kv' && backend !== 'd1') return new Response('ready')
		const worker = workers[backend]
		const event = {
			ctx,
			signal: request.signal,
			env: { EPOCH: url.searchParams.get('epoch') ?? 'initial' },
		}
		if (action === 'stream') {
			return worker.run({ ...event, responseBody: 'scope' }, async (sdk) => {
				const { instance } = await sdk.plugin(Counter.nodeAddress()).instance()
				return new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							instance.increment()
							controller.enqueue(new TextEncoder().encode(JSON.stringify(instance.read())))
							controller.close()
						},
					}),
				)
			})
		}
		return worker.run(event, async (sdk) => {
			const { instance } = await sdk.plugin(Counter.nodeAddress()).instance()
			if (action === 'increment' || action === 'increment-both') instance.increment()
			if (action === 'increment-both') {
				const { instance: sibling } = await sdk.plugin(Counter.nodeAddress('sibling')).instance()
				sibling.increment()
			}
			return Response.json(instance.read())
		})
	},
}
