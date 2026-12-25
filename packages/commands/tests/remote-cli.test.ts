import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { nodeHttpBatchRpcResponse, RpcTarget } from 'capnweb'
import { describe, expect, it } from 'vitest'
import {
	createRemoteCommandCli,
	discoverCommandManifest,
	readCommandFailure,
	type CommandGatewayRpc,
} from '../src/capnweb'
import type { CommandManifestEntry } from '@pluxel/commands/manifest'

const weather: CommandManifestEntry = {
	path: 'Weather.admin.forecast',
	description: 'Weather.',
	inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
	outputSchema: { type: 'string' },
	cli: { routes: ['local-only'], positionals: ['city'] },
	annotations: { effect: 'read' },
}
const billing: CommandManifestEntry = {
	...weather,
	path: 'billing.forecast',
	description: 'Bill.',
}
const shortcut = {
	path: 'Weather.admin.forecast',
	route: 'wx',
	description: 'Short.',
}

describe('public command CLI', () => {
	it('dispatches single-invoke gateway RPC in one authenticated HTTP batch', async () => {
		class GatewayRoot extends RpcTarget implements CommandGatewayRpc {
			async invoke(path: string, input: unknown): Promise<unknown> {
				const { city } = input as { city: string }
				if (path === 'Weather.admin.forecast') return 'weather:' + city
				if (path === 'billing.forecast') return 'billing:' + city
				throw new Error('Unexpected path: ' + path)
			}
		}

		const seen: unknown[] = []
		const server = createServer((req, res) => {
			seen.push([req.method, req.headers.authorization])
			void nodeHttpBatchRpcResponse(req, res, new GatewayRoot())
		})
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		try {
			const cli = createRemoteCommandCli([weather, billing], { shortcuts: [shortcut] })
			const weatherCall = cli.resolve(['wx', '上海'])
			const billingCall = cli.resolve(['billing', 'forecast', '上海'])
			const request = new Request('http://127.0.0.1:' + (server.address() as AddressInfo).port, {
				headers: { authorization: 'integration-test' },
			})
			expect(await weatherCall.invoke(request)).toBe('weather:上海')
			expect(await billingCall.invoke(request)).toBe('billing:上海')
			expect(seen).toEqual([
				['POST', 'integration-test'],
				['POST', 'integration-test'],
			])
		} finally {
			await server[Symbol.asyncDispose]()
		}
	})

	it('publishes help and dispatch for canonical paths and shortcuts, recording diagnostics on live subsets', () => {
		const long = { ...shortcut, route: 'wx extra', path: 'billing.forecast', cli: {} }
		const cli = createRemoteCommandCli([weather, billing], { shortcuts: [shortcut, long] })

		expect(cli.help('wx').map((d) => d.usage)).toEqual(['wx <city>', 'wx extra --city <string>'])
		expect(cli.resolve(['wx', 'extra', '--city=上海'])).toMatchObject({
			path: 'billing.forecast',
			route: 'wx extra',
			candidate: { city: '上海' },
		})
		expect(() => cli.resolve(['wx extra', '--city=上海'])).toThrow('Unknown command')
		expect(() => cli.resolve(['Weather.admin.forecast', '上海'])).toThrow('Unknown command')
		expect(() => cli.resolve(['local-only'])).toThrow('Unknown command')
		expect(() => cli.resolve(['weather', 'forecast', '上海'])).toThrow('Unknown command')
		expect(cli.resolve(['Weather', 'admin', 'forecast', '上海'])).toMatchObject({
			path: 'Weather.admin.forecast',
			route: 'Weather admin forecast',
			candidate: { city: '上海' },
		})

		expect(() => createRemoteCommandCli([weather, billing], { shortcuts: [long, long] })).toThrow(
			'Duplicate shortcut',
		)
		expect(() =>
			createRemoteCommandCli([weather, billing], {
				shortcuts: [{ ...long, route: 'Weather elsewhere' }],
			}),
		).toThrow('public command prefix')
		expect(() => createRemoteCommandCli([billing], { shortcuts: [shortcut] })).toThrow(
			'targets unknown command',
		)

		// When resolving against a live subset with reservedFirstWords, incompatible shortcuts produce diagnostics
		const subset = createRemoteCommandCli([billing], {
			shortcuts: [shortcut, long],
			reservedFirstWords: ['Weather'],
		})
		expect(subset.help().map((d) => d.routes[0])).toEqual(['billing forecast', 'wx extra'])
		expect(subset.diagnostics).toEqual([
			{ route: 'wx', message: expect.stringContaining('unknown command') },
		])

		const schemaChanged = createRemoteCommandCli(
			[
				{
					...weather,
					cli: {},
					inputSchema: { type: 'object', properties: { area: { type: 'string' } } },
				},
			],
			{
				shortcuts: [{ ...shortcut, cli: { positionals: ['city'] } }],
				reservedFirstWords: ['Weather'],
			},
		)
		expect(schemaChanged.help().map((d) => d.routes[0])).toEqual(['Weather admin forecast'])
		expect(() => schemaChanged.resolve(['wx', '上海'])).toThrow('Unknown command')
		expect(schemaChanged.diagnostics[0]).toMatchObject({
			route: 'wx',
			message: expect.stringContaining('Unknown input field'),
		})
	})

	it('handles hyphenated and underscored segments and rejects non-canonical paths', () => {
		const hyphenated = createRemoteCommandCli([{ ...weather, path: 'my_group.read-note' }])
		expect(hyphenated.help()[0]?.usage).toBe('my_group read-note <city>')
		expect(hyphenated.resolve(['my_group', 'read-note', '上海'])).toMatchObject({
			path: 'my_group.read-note',
			candidate: { city: '上海' },
		})
		expect(() =>
			createRemoteCommandCli([{ ...weather, path: "my group's weather.forecast" }]),
		).toThrow('Invalid command path')
	})

	it('validates canonical required contexts and projects preflight input errors synchronously', () => {
		const member: CommandManifestEntry = {
			...weather,
			requiredContexts: ['request.origin', 'weather.region'],
			errorReasons: ['city_not_found'],
		}
		const cli = createRemoteCommandCli([member])
		expect(() =>
			createRemoteCommandCli([
				{ ...member, requiredContexts: ['weather.region', 'request.origin'] },
			]),
		).toThrow('sorted unique context names')
		let invalidInputError: unknown
		try {
			cli.resolve(['Weather', 'admin', 'forecast'], { input: { city: 42 } })
		} catch (error) {
			invalidInputError = error
		}
		expect(readCommandFailure(invalidInputError)).toMatchObject({
			_tag: 'InputValidationError',
			issues: [{ path: ['city'] }],
		})
	})

	it('rejects discoverCommandManifest when the endpoint does not expose catalog', async () => {
		class SandboxRoot extends RpcTarget implements CommandGatewayRpc {
			async invoke(): Promise<unknown> {
				return null
			}
		}
		const server = createServer((req, res) => {
			void nodeHttpBatchRpcResponse(req, res, new SandboxRoot())
		})
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		try {
			const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
			await expect(discoverCommandManifest(new Request(url))).rejects.toThrow(/.+/)
		} finally {
			await server[Symbol.asyncDispose]()
		}
	})
})
