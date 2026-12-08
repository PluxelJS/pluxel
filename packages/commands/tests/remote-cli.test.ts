import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { nodeHttpBatchRpcResponse, RpcTarget } from 'capnweb'
import { describe, expect, it } from 'vitest'
import {
	createRemoteCommandCli,
	readCommandFailure,
	type CommandManifestEntry,
} from '../src/capnweb'

const weather: CommandManifestEntry = {
	group: 'Weather',
	method: 'forecast',
	description: 'Weather.',
	inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
	outputSchema: { type: 'string' },
	cli: { routes: ['local-only'], positionals: ['city'] },
}
const billing = { ...weather, group: 'billing', description: 'Bill.' }
const shortcut = { group: 'Weather', method: 'forecast', route: 'wx', description: 'Short.' }

describe('public command CLI', () => {
	it('calls the selected native method in one authenticated HTTP batch even after retargeting', async () => {
		class Forecast extends RpcTarget {
			constructor(readonly id: string) {
				super()
			}
			forecast({ city }: { city: string }) {
				return this.id + city
			}
		}
		class Root extends RpcTarget {
			get Weather() {
				return new Forecast('weather:')
			}
			get billing() {
				return new Forecast('billing:')
			}
		}
		const seen: unknown[] = []
		const server = createServer((req, res) => {
			seen.push([req.method, req.headers.authorization])
			void nodeHttpBatchRpcResponse(req, res, new Root())
		})
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		try {
			const cli = createRemoteCommandCli([weather, billing], [shortcut])
			const call = cli.resolve(['wx', '上海'])!
			cli.setShortcuts([{ ...shortcut, group: 'billing' }])
			const request = new Request('http://127.0.0.1:' + (server.address() as AddressInfo).port, {
				headers: { authorization: 'integration-test' },
			})
			expect(await call.invoke(request)).toBe('weather:上海')
			expect(await cli.resolve(['wx', '上海'])!.invoke(request)).toBe('billing:上海')
			expect(seen).toEqual([
				['POST', 'integration-test'],
				['POST', 'integration-test'],
			])
		} finally {
			await server[Symbol.asyncDispose]()
		}
	})
	it('publishes help and dispatch for the same routes, retaining valid decisions on conflicts', () => {
		const long = { ...shortcut, route: 'wx extra', group: 'billing', cli: {} }
		const cli = createRemoteCommandCli([weather, billing], [shortcut, long])
		expect(cli.list(['wx']).map((d) => d.usage)).toEqual(['wx <city>', 'wx extra --city <string>'])
		expect(cli.resolve(['wx', 'extra', '--city=上海'])).toMatchObject({
			group: 'billing',
			candidate: { city: '上海' },
		})
		expect(cli.resolve(['wx extra', '--city=上海'])).toBeUndefined()
		expect(cli.resolve(['local-only'])).toBeUndefined()
		expect(cli.resolve(['weather', 'forecast', '上海'])).toBeUndefined()
		expect(cli.resolve(['Weather', 'forecast', '上海'])).toMatchObject({
			group: 'Weather',
			candidate: { city: '上海' },
		})
		expect(() => cli.setShortcuts([long, long])).toThrow('Duplicate shortcut')
		expect(() => cli.setShortcuts([{ ...long, route: 'Weather elsewhere' }])).toThrow(
			'public group',
		)
		expect(cli.resolve(['wx', '上海'])?.group).toBe('Weather')
		cli.updateMembers([billing])
		expect(cli.list().map((d) => d.routes[0])).toEqual(['billing forecast', 'wx extra'])
		expect(cli.diagnostics).toEqual([
			{ route: 'wx', message: expect.stringContaining('unavailable') },
		])
		expect(() => cli.setShortcuts([{ ...long, route: 'Weather else' }])).toThrow('public group')
		cli.updateMembers([weather, billing])
		expect(cli.diagnostics).toEqual([])
		cli.setShortcuts([{ ...shortcut, cli: { positionals: ['city'] } }])
		cli.updateMembers([
			{
				...weather,
				cli: {},
				inputSchema: { type: 'object', properties: { area: { type: 'string' } } },
			},
		])
		expect(cli.list().map((d) => d.routes[0])).toEqual(['Weather forecast'])
		expect(cli.resolve(['wx', '上海'])).toBeUndefined()
		expect(cli.diagnostics[0]).toMatchObject({
			route: 'wx',
			message: expect.stringContaining('Unknown input field'),
		})
	})
	it('keeps arbitrary public names as exact tokens and shell-quotes them for help', () => {
		const cli = createRemoteCommandCli([
			{ ...weather, group: "my group's weather", method: '预报' },
		])
		expect(cli.list()[0]?.usage).toBe("'my group'\\''s weather' '预报' <city>")
		expect(cli.resolve(["my group's weather", '预报', '上海'])?.candidate).toEqual({ city: '上海' })
	})
	it('accepts canonical required contexts and projects preflight input errors', async () => {
		const member = { ...weather, requiredContexts: ['request.origin', 'weather.region'] }
		const cli = createRemoteCommandCli([member])
		expect(() =>
			cli.updateMembers([{ ...member, requiredContexts: ['weather.region', 'request.origin'] }]),
		).toThrow('sorted unique context names')
		const call = cli.resolve(['Weather', 'forecast'], { input: { city: 42 } })!
		await expect(call.invoke({ url: 'not-a-url' })).rejects.toSatisfy(
			(error) => readCommandFailure(error)?._tag === 'InputValidationError',
		)
	})
})
