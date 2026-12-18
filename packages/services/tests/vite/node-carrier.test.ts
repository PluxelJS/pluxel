import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { describe, expect, it, vi } from 'vitest'
import {
	attachSrvxViteNodeCarrier,
	createViteNodeElysiaApplicationCarrier,
	createSrvxViteNodeCarrierClose,
	dispatchSrvxViteNodeRequest,
} from '../../src/development/vite-node-carrier'

function createServer() {
	const error = vi.fn()
	const ssrFixStacktrace = vi.fn()
	return {
		error,
		server: {
			config: { logger: { error } },
			ssrFixStacktrace,
		} as unknown as ViteDevServer,
		ssrFixStacktrace,
	}
}

function createRequest(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
	return {
		aborted: false,
		destroyed: false,
		...overrides,
	} as IncomingMessage
}

function createResponse(overrides: Partial<ServerResponse> = {}) {
	const end = vi.fn()
	const destroy = vi.fn()
	return {
		destroy,
		destroyed: false,
		end,
		headersSent: false,
		statusCode: 200,
		statusMessage: 'OK',
		writableEnded: false,
		...overrides,
	} as unknown as ServerResponse
}

function createUpgradeServer() {
	const httpServer = new EventEmitter()
	const use = vi.fn()
	const error = vi.fn()
	const server = {
		config: {
			base: '/base/',
			logger: { error },
			server: { hmr: { path: 'hmr' }, port: 5173 },
		},
		httpServer,
		middlewares: { use },
		ssrFixStacktrace: vi.fn(),
	} as unknown as ViteDevServer
	return { error, httpServer, server, use }
}

function createUpgradeRequest(url: string, protocol?: string): IncomingMessage {
	return {
		headers: protocol === undefined ? {} : { 'sec-websocket-protocol': protocol },
		url,
	} as IncomingMessage
}

describe('Vite Node carrier boundaries', () => {
	it('keeps the configured browser origin separate from physical listener facts', async () => {
		const { server } = createUpgradeServer()
		server.resolvedUrls = { local: ['http://127.0.0.1:4811/'], network: [] }
		const carrier = createViteNodeElysiaApplicationCarrier(server, {
			fetch: async () => new Response(),
			matches: () => false,
			publicOrigin: 'https://bot-new-omni.localhost',
		})
		try {
			expect(carrier.metadata.publicOrigin).toBe('https://bot-new-omni.localhost')
			expect(carrier.metadata.url.href).toBe('http://127.0.0.1:4811/')
			expect(carrier.metadata.port).toBe(4811)
			expect(carrier.metadata.hostname).toBe('127.0.0.1')
		} finally {
			await carrier.close()
		}
	})

	it('runs carrier HTML through the active Vite index pipeline', async () => {
		const transformedUrls: string[] = []
		const server = await createViteServer({
			configFile: false,
			appType: 'custom',
			logLevel: 'silent',
			optimizeDeps: { noDiscovery: true, include: [] },
			server: { host: '127.0.0.1', port: 0, watch: null },
			plugins: [
				{
					name: 'test-html-transform',
					transformIndexHtml: {
						order: 'pre',
						handler(html, context) {
							transformedUrls.push(context.originalUrl ?? context.path)
							return html.replace('</head>', '<meta name="carrier-transform" /></head>')
						},
					},
				},
				{
					name: 'test-vite-carrier',
					configureServer(vite) {
						attachSrvxViteNodeCarrier(vite, {
							transformViteHtml: true,
							shouldHandle: (request) => request.url?.startsWith('/__pluxel/workbench') ?? false,
							fetch: () =>
								new Response('<!doctype html><html><head></head><body>workbench</body></html>', {
									status: 201,
									headers: {
										'content-length': '1',
										'content-type': 'text/html; charset=utf-8',
										'x-carrier': 'preserved',
									},
								}),
						})
					},
				},
			],
		})
		try {
			await server.listen()
			const address = server.httpServer?.address() as AddressInfo
			const response = await fetch(
				`http://127.0.0.1:${address.port}/__pluxel/workbench?source=test`,
			)
			const html = await response.text()

			expect(response.status).toBe(201)
			expect(response.headers.get('x-carrier')).toBe('preserved')
			expect(response.headers.get('content-length')).not.toBe('1')
			expect(html).toContain('name="carrier-transform"')
			expect(html).toContain('/@vite/client')
			expect(transformedUrls).toEqual(['/__pluxel/workbench?source=test'])
		} finally {
			await server.close()
		}
	}, 15_000)

	it('normalizes and handles a rejected handler without a reason', async () => {
		const { error, server, ssrFixStacktrace } = createServer()
		const response = createResponse()

		dispatchSrvxViteNodeRequest(server, () => Promise.reject(undefined), createRequest(), response)
		await vi.waitFor(() => expect(error).toHaveBeenCalledOnce())

		const message = error.mock.calls[0]![0] as string
		const reported = error.mock.calls[0]![1].error as Error
		expect(message).toContain('[services/elysia/vite] srvx request dispatch failed')
		expect(message).toContain('without a rejection reason')
		expect(reported).toBeInstanceOf(Error)
		expect(reported.message).toContain('without a rejection reason')
		expect(ssrFixStacktrace).not.toHaveBeenCalled()
		expect(response.statusCode).toBe(500)
		expect(response.statusMessage).toBe('')
		expect(response.end).toHaveBeenCalledOnce()
	})

	it('treats client disconnect rejection as an expected request termination', async () => {
		const { error, server, ssrFixStacktrace } = createServer()
		const response = createResponse({ destroyed: true })

		dispatchSrvxViteNodeRequest(
			server,
			() => Promise.reject(undefined),
			createRequest({ aborted: true }),
			response,
		)
		await Promise.resolve()
		await Promise.resolve()

		expect(error).not.toHaveBeenCalled()
		expect(ssrFixStacktrace).not.toHaveBeenCalled()
		expect(response.end).not.toHaveBeenCalled()
	})

	it('shares one normalized close result across concurrent callers', async () => {
		const detach = vi.fn()
		const closeCarrier = vi.fn(() => Promise.reject(undefined))
		const close = createSrvxViteNodeCarrierClose(detach, closeCarrier)

		const first = close()
		const second = close()
		expect(second).toBe(first)
		await expect(first).rejects.toThrow('srvx carrier close failed without a rejection reason')
		await expect(second).rejects.toThrow('srvx carrier close failed without a rejection reason')
		expect(detach).toHaveBeenCalledOnce()
		expect(closeCarrier).toHaveBeenCalledOnce()
	})

	it.each(['vite-hmr', 'vite-ping'])('leaves exact %s upgrades to Vite', async (protocol) => {
		const { httpServer, server } = createUpgradeServer()
		const matches = vi.fn(() => true)
		const handle = vi.fn()
		const attachment = attachSrvxViteNodeCarrier(server, {
			fetch: () => new Response('Not Found', { status: 404 }),
			businessWebSocket: { matches, handle },
		})
		try {
			httpServer.emit(
				'upgrade',
				createUpgradeRequest('/base/hmr?token=test', protocol),
				new PassThrough(),
				Buffer.alloc(0),
			)
			expect(matches).not.toHaveBeenCalled()
			expect(handle).not.toHaveBeenCalled()
		} finally {
			await attachment.close()
		}
	})

	it('delegates ordinary and non-HMR-path upgrades to the business carrier', async () => {
		const { httpServer, server } = createUpgradeServer()
		const matches = vi.fn(() => true)
		const handle = vi.fn()
		const attachment = attachSrvxViteNodeCarrier(server, {
			fetch: () => new Response('Not Found', { status: 404 }),
			businessWebSocket: { matches, handle },
		})
		try {
			const ordinarySocket = new PassThrough()
			httpServer.emit(
				'upgrade',
				createUpgradeRequest('/__pluxel/runtime/session'),
				ordinarySocket,
				Buffer.from('ordinary'),
			)
			const nonHmrPathSocket = new PassThrough()
			httpServer.emit(
				'upgrade',
				createUpgradeRequest('/business', 'vite-hmr'),
				nonHmrPathSocket,
				Buffer.from('business'),
			)

			expect(matches).toHaveBeenCalledTimes(2)
			expect(handle).toHaveBeenNthCalledWith(
				1,
				expect.objectContaining({ url: '/__pluxel/runtime/session' }),
				ordinarySocket,
				Buffer.from('ordinary'),
			)
			expect(handle).toHaveBeenNthCalledWith(
				2,
				expect.objectContaining({ url: '/business' }),
				nonHmrPathSocket,
				Buffer.from('business'),
			)
		} finally {
			await attachment.close()
		}
	})

	it('removes its business upgrade listener when the attachment closes', async () => {
		const { httpServer, server } = createUpgradeServer()
		const matches = vi.fn(() => true)
		const handle = vi.fn()
		const baseline = httpServer.listenerCount('upgrade')
		const attachment = attachSrvxViteNodeCarrier(server, {
			fetch: () => new Response('Not Found', { status: 404 }),
			businessWebSocket: { matches, handle },
		})
		expect(httpServer.listenerCount('upgrade')).toBe(baseline + 1)

		await attachment.close()
		expect(httpServer.listenerCount('upgrade')).toBe(baseline)
		httpServer.emit(
			'upgrade',
			createUpgradeRequest('/__pluxel/runtime/session'),
			new PassThrough(),
			Buffer.alloc(0),
		)
		expect(matches).not.toHaveBeenCalled()
		expect(handle).not.toHaveBeenCalled()
	})

	it('includes failure details in Vite logger messages for business upgrade errors', async () => {
		const { error, httpServer, server } = createUpgradeServer()
		const socket = new PassThrough()
		const destroy = vi.spyOn(socket, 'destroy')
		const attachment = attachSrvxViteNodeCarrier(server, {
			fetch: () => new Response('Not Found', { status: 404 }),
			businessWebSocket: {
				matches: () => true,
				handle: () => Promise.reject(new Error('upgrade boom')),
			},
		})
		try {
			httpServer.emit(
				'upgrade',
				createUpgradeRequest('/__pluxel/runtime/session'),
				socket,
				Buffer.alloc(0),
			)
			await vi.waitFor(() => expect(error).toHaveBeenCalledOnce())
			const [message, options] = error.mock.calls[0]! as [string, { error: Error }]
			expect(message).toContain('[services/elysia/vite] business WebSocket upgrade failed')
			expect(message).toContain('upgrade boom')
			expect(options.error.message).toBe('upgrade boom')
			expect(destroy).toHaveBeenCalledOnce()
		} finally {
			await attachment.close()
		}
	})
})
