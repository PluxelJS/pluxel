import { createScriptScope } from '@pluxel/agent-sdk/host'
import { execFileSync } from 'node:child_process'
import { BasePlugin, Plugin } from '@pluxel/core'
import { installOwnerViewService } from '@pluxel/core/host'
import { plugin, createHost, defineHostService } from '@pluxel/host'
import { Commands } from '@pluxel/commands/pluxel'
import { createElysiaHandler, ElysiaApp } from '@pluxel/services/elysia'
import { servicesPreset } from '@pluxel/services/preset'
import { expect, it } from 'vitest'

export abstract class Greeting {
	abstract message(): string
}

@Plugin()
class Greeter extends BasePlugin {
	init() {
		const greeting = this.ctx.service(Greeting)
		this.ctx.service(ElysiaApp).get('/greeting', () => greeting.message())
	}
}

it('imports the Fetch entry without loading the Node Host, ZenFS or a listener', () => {
	const handlerType = execFileSync(
		process.execPath,
		[
			'--conditions=@pluxel/source',
			'--import',
			'tsx',
			'--input-type=module',
			'--eval',
			`
		import { registerHooks } from 'node:module'
		const nodeOnly = new Set(['@pluxel/host', '@pluxel/core/host', '@zenfs/core', 'srvx/node', 'crossws/adapters/node'])
		registerHooks({ resolve(specifier, context, next) {
			if (nodeOnly.has(specifier)) throw new Error('Fetch entry loaded ' + specifier)
			return next(specifier, context)
		} })
		const { createElysiaHandler } = await import('@pluxel/services/elysia')
		process.stdout.write(typeof createElysiaHandler)
		`,
		],
		{ cwd: new URL('../', import.meta.url), encoding: 'utf8' },
	)
	expect(handlerType).toBe('function')
})

it('runs a custom service and Script governance with the Workbench disabled', async () => {
	const greeting = defineHostService({
		name: 'Greeting',
		provides: [
			installOwnerViewService(Greeting, {
				createRoot: () => ({}),
				createView: (_root, owner) => ({
					message: () => `Hello from ${owner.pluginInfo?.displayName}`,
				}),
			}),
		],
	})
	const services = await servicesPreset(
		{ root: process.cwd(), mode: 'test', env: {}, bindings: {} },
		{ workbench: false },
	)
	await using host = await createHost({
		plugins: [plugin(Greeter, { autoStart: true })],
		services: [greeting, ...services.toReversed()],
	})
	await host.start()
	const fetch = createElysiaHandler(host)
	const response = await fetch(new Request('http://local.test/greeting'))
	expect(await response.text()).toBe('Hello from Greeter')
	expect(host.ctx.service(Commands).snapshot().descriptors).toEqual([])
	await using scope = createScriptScope({ ctx: host.ctx })
	expect(await scope.sdk.plugins.list()).toMatchObject({
		nodes: [{ address: Greeter.nodeAddress(), lifecycleState: 'running' }],
	})
	const session = await fetch(new Request('http://local.test/__pluxel/runtime/session'))
	expect(session.status).toBe(400)
	await session.body?.cancel()
	const shell = await fetch(
		new Request('http://local.test/__pluxel/workbench', {
			headers: { accept: 'text/html' },
		}),
	)
	expect(shell.status).toBe(404)
	await shell.body?.cancel()
})
