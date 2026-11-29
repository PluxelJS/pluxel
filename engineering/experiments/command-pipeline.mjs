import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'

const fromCommands = createRequire(new URL('../../packages/commands/package.json', import.meta.url))
const fromWorkbench = createRequire(
	new URL('../../packages/workbench/package.json', import.meta.url),
)
const { defineCommand, Result } = fromCommands('@pluxel/commands')
const { Type, obj } = fromCommands('@pluxel/commands/typebox')
const { toCapnweb } = fromCommands('@pluxel/commands/capnweb')
const { newHttpBatchRpcSession, newWebSocketRpcSession, nodeHttpBatchRpcResponse, RpcTarget } =
	fromCommands('capnweb')
const { WebSocketServer } = fromWorkbench('ws')

const calls = []
const resolve = defineCommand({
	name: 'resolve',
	description: '将地点解析为预报使用的城市。',
	input: obj({ query: Type.String() }),
	execute({ query }) {
		calls.push('resolve')
		if (query === '虹桥') return Result.ok({ city: '上海' })
		if (query === '海口') return Result.ok({ city: '海口' })
		return Result.err({ code: 'REJECTED', reason: 'unknown_place', message: '查无此地' })
	},
})
const forecast = defineCommand({
	name: 'forecast',
	description: '读取示例城市的预报。',
	input: obj({ city: Type.Union([Type.Literal('上海'), Type.Literal('海口')]) }),
	execute({ city }) {
		calls.push('forecast')
		return Result.ok({ city, temperatureC: city === '上海' ? 12 : 26 })
	},
})
const recommend = defineCommand({
	name: 'recommend',
	description: '根据气温给出行李建议。',
	input: obj({ temperatureC: Type.Number() }),
	execute({ temperatureC }) {
		calls.push('recommend')
		return Result.ok({ item: temperatureC < 16 ? '外套' : '遮阳帽' })
	},
})

// Keep the existing wire validation and change the success/error boundary on the server.
function commandGroup(members) {
	const Methods = toCapnweb(members)
	class Group extends Methods {}
	for (const name of Object.keys(members)) {
		const invoke = Methods.prototype[name]
		Object.defineProperty(Group.prototype, name, {
			async value(input) {
				const result = await invoke.call(this, input)
				if (result.ok) return result.value
				throw Object.assign(new Error(result.error.message), result.error)
			},
		})
	}
	return Group
}

const Places = commandGroup({ resolve })
const Weather = commandGroup({ forecast })
const Packing = commandGroup({ recommend })

class Gateway extends RpcTarget {
	places() {
		return new Places({})
	}
	weather() {
		return new Weather({})
	}
	packing() {
		return new Packing({})
	}
}

async function packingAdvice(url, query) {
	using remote = newHttpBatchRpcSession(url)
	using places = remote.places()
	using weather = remote.weather()
	using packing = remote.packing()
	using place = places.resolve({ query })
	using report = weather.forecast({ city: place.city })
	return await packing.recommend({ temperatureC: report.temperatureC })
}

async function coldWeatherAdvice(remote, query) {
	using places = remote.places()
	using weather = remote.weather()
	using place = places.resolve({ query })
	const report = await weather.forecast({ city: place.city })
	if (report.temperatureC >= 16) return null
	using packing = remote.packing()
	return await packing.recommend({ temperatureC: report.temperatureC })
}

let posts = 0
let connections = 0
const server = createServer((request, response) => {
	if (request.method === 'POST') posts++
	void nodeHttpBatchRpcResponse(request, response, new Gateway())
})
const sockets = new WebSocketServer({ server })
sockets.on('connection', (socket) => {
	connections++
	const peer = newWebSocketRpcSession(socket, new Gateway())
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

	await assert.rejects(packingAdvice(`http://${host}`, '未知'), {
		code: 'REJECTED',
		reason: 'unknown_place',
	})
	assert.equal(posts, 2)
	assert.deepEqual(calls.splice(0), ['resolve'])
	console.log('HTTP batch: 1 POST, REJECTED/unknown_place, 0 downstream handlers')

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
