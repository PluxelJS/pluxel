import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const fromCommands = createRequire(new URL('../../packages/commands/package.json', import.meta.url))
const fromWorkbench = createRequire(
	new URL('../../packages/workbench/package.json', import.meta.url),
)
const { BasePlugin, Plugin } = await import('../../packages/core/dist/index.mjs')
const { __definePluginRef, __setPluginDefinition, PLUGIN_LOWERING_ABI_VERSION } =
	await import('../../packages/core/dist/toolchain.mjs')
const { Result } = await import('../../packages/core/dist/better-result.mjs')
const { createHost, plugin } = await import('../../packages/host/dist/index.mjs')
const {
	CommandRejectedError,
	Commands,
	commands,
	createCommandGateway,
	defineCommandSpec,
	definePluginCommands,
	defineCommandApi,
} = await import('../../packages/commands/dist/pluxel.mjs')
const { Type } = await import('../../packages/commands/dist/typebox.mjs')
const { openCapnwebSession, readCommandFailure } =
	await import('../../packages/commands/dist/capnweb.mjs')
const { newHttpBatchRpcSession, newWebSocketRpcSession, nodeHttpBatchRpcResponse } = await import(
	pathToFileURL(fromCommands.resolve('capnweb').replace(/\.cjs$/, '.js')).href
)
const { WebSocketServer } = fromWorkbench('ws')

const calls = []
class Advice extends BasePlugin {
	init() {
		this.ctx.service(Commands).register(definitions, {
			places: {
				resolve({ query }) {
					calls.push('resolve')
					if (query === '虹桥') return Result.ok({ city: '上海' })
					if (query === '海口') return Result.ok({ city: '海口' })
					return Result.err(
						new CommandRejectedError({ reason: 'unknown_place', message: '查无此地' }),
					)
				},
			},
			weather: {
				forecast({ city }) {
					calls.push('forecast')
					return Result.ok({ city, temperatureC: city === '上海' ? 12 : 26 })
				},
			},
			packing: {
				recommend({ temperatureC }) {
					calls.push('recommend')
					return Result.ok({ item: temperatureC < 16 ? '外套' : '遮阳帽' })
				},
			},
		})
	}
}
Plugin()(Advice)
const adviceDefinition = {
	entry: {
		kind: 'source-entry',
		sourceSpace: 'command-experiment',
		path: 'command-pipeline.mjs',
	},
	exportName: 'Advice',
}
__setPluginDefinition(Advice, {
	abiVersion: PLUGIN_LOWERING_ABI_VERSION,
	kind: 'plugin',
	definition: adviceDefinition,
})
const AdviceRef = __definePluginRef({
	abiVersion: PLUGIN_LOWERING_ABI_VERSION,
	definition: adviceDefinition,
})

const definitions = definePluginCommands(AdviceRef, {
	places: {
		resolve: defineCommandSpec({
			description: '将地点解析为预报使用的城市。',
			input: Type.Object({ query: Type.String() }),
			output: Type.Object({ city: Type.String() }),
			annotations: { effect: 'read' },
		}),
	},
	weather: {
		forecast: defineCommandSpec({
			description: '读取示例城市的预报。',
			input: Type.Object({ city: Type.Union([Type.Literal('上海'), Type.Literal('海口')]) }),
			output: Type.Object({ city: Type.String(), temperatureC: Type.Number() }),
			annotations: { effect: 'read' },
		}),
	},
	packing: {
		recommend: defineCommandSpec({
			description: '根据气温给出行李建议。',
			input: Type.Object({ temperatureC: Type.Number() }),
			output: Type.Object({ item: Type.String() }),
			annotations: { effect: 'read' },
		}),
	},
})
const commandGateway = await createCommandGateway(defineCommandApi(definitions))
await using application = await createHost({
	plugins: [plugin(Advice, { autoStart: true })],
	services: [commands()],
	document: false,
})
await application.start()
const directory = application.ctx.service(Commands)

function openSession() {
	return openCapnwebSession(commandGateway, directory)
}

async function packingAdvice(url, query) {
	using remote = newHttpBatchRpcSession(url)
	using place = remote.invoke('places.resolve', { query })
	using report = remote.invoke('weather.forecast', { city: place.city })
	return await remote.invoke('packing.recommend', { temperatureC: report.temperatureC })
}

async function coldWeatherAdvice(remote, query) {
	using place = remote.invoke('places.resolve', { query })
	const report = await remote.invoke('weather.forecast', { city: place.city })
	if (report.temperatureC >= 16) return null
	return await remote.invoke('packing.recommend', { temperatureC: report.temperatureC })
}

let posts = 0
let connections = 0
const server = createServer((request, response) => {
	if (request.method === 'POST') posts++
	void nodeHttpBatchRpcResponse(request, response, openSession())
})
const sockets = new WebSocketServer({ server })
sockets.on('connection', (socket) => {
	connections++
	const peer = newWebSocketRpcSession(socket, openSession())
	socket.once('close', () => peer[Symbol.dispose]())
})

try {
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const host = `127.0.0.1:${server.address().port}`
	assert.deepEqual(await packingAdvice(`http://${host}`, '虹桥'), { item: '外套' })
	assert.equal(posts, 1)
	assert.deepEqual(calls.splice(0), ['resolve', 'forecast', 'recommend'])
	console.log('HTTP batch: 1 POST, resolve → forecast → recommend, 外套')

	await assert.rejects(packingAdvice(`http://${host}`, '未知'), (error) => {
		const failure = readCommandFailure(error)
		return failure?.path === 'places.resolve' && failure.reason === 'unknown_place'
	})
	assert.equal(posts, 2)
	assert.deepEqual(calls.splice(0), ['resolve'])
	console.log('HTTP batch: 1 POST, CommandRejectedError/unknown_place, 0 downstream handlers')

	using session = newWebSocketRpcSession(`ws://${host}`)
	assert.deepEqual(await coldWeatherAdvice(session, '虹桥'), { item: '外套' })
	assert.deepEqual(calls.splice(0), ['resolve', 'forecast', 'recommend'])
	assert.equal(await coldWeatherAdvice(session, '海口'), null)
	assert.deepEqual(calls, ['resolve', 'forecast'])
	assert.equal(connections, 1)
	console.log('WebSocket: 1 connection, cold → 3 handlers, warm → 2 handlers')
} finally {
	for (const socket of sockets.clients) socket.terminate()
	await new Promise((closed, reject) =>
		sockets.close((error) => (error ? reject(error) : closed())),
	)
	await new Promise((closed, reject) => server.close((error) => (error ? reject(error) : closed())))
}
