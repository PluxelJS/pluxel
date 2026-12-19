// One portable snapshot script, two real Vite consoles, and an uploaded artifact on a Node Host.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'vite'
import { vitePreset } from '@pluxel/services/vite'
import { PLUGIN_LOWERING_ABI_VERSION } from '@pluxel/core/toolchain'
import { getScriptResult, listHosts, runScript } from '@pluxel/agent-sdk'

await using resources = new AsyncDisposableStack()
const root = await mkdtemp(join(tmpdir(), 'pluxel-command-script-'))
resources.defer(() => rm(root, { recursive: true, force: true }))
const workspace = resolve(import.meta.dirname, '../../../..')
const profile = 'commands'
process.env.PLUXEL_DEV_PROJECT = root
process.env.PLUXEL_DEV_PROFILE = profile
// Reuse the reference application's installed service peers, including its native HTTP carrier.
await symlink(
	join(workspace, 'projects/plugin-host/node_modules'),
	join(root, 'node_modules'),
	'dir',
)
await writeFile(
	join(root, 'package.json'),
	JSON.stringify({
		name: '@test/command-app',
		type: 'module',
		pluxel: { dev: { default: profile, [profile]: { root: '.', command: 'vite' } } },
	}),
)
const file = join(root, 'snapshot.ts')
await writeFile(
	file,
	`import type { Script } from '@pluxel/agent-sdk/host'
import { Commands } from '@pluxel/commands/control'
export default ((sdk) => sdk.ctx.service(Commands).snapshot()) satisfies Script
`,
)
const exerciseForecast = `
	const catalog = ctx.service(Commands)
	const [forecast] = catalog.snapshot().descriptors
	if (!forecast) throw new Error('Forecast command is unavailable')
	const missing = await catalog.execute(forecast, { city: 'Taipei' }, { signal })
	if (missing.isOk() || missing.error._tag !== 'ContextRequiredError')
		throw new Error('Expected a required context failure before invoking the forecast')
	const context = [permContext.of(createPermContext('user:weather'))]
	const result = await catalog.execute(forecast, { city: 'Taipei' }, { signal, context })
	if (result.isErr()) throw result.error
	if (result.value !== 18) throw new Error('Unexpected forecast')
`
const localCheckFile = join(root, 'forecast.ts')
await writeFile(
	localCheckFile,
	`import type { Script } from '@pluxel/agent-sdk/host'
import { Commands } from '@pluxel/commands/control'
import { createPermContext, permContext } from '@pluxel/services/permissions'
export default (async ({ ctx }, { signal }) => {
${exerciseForecast}
	return result.value
}) satisfies Script
`,
)
const forecastFile = join(root, 'dist', 'weather.mjs')
await mkdir(join(root, 'dist'), { recursive: true })
await writeFile(
	forecastFile,
	`import { BasePlugin, Plugin } from '@pluxel/core'
import { __definePluginRef, __setPluginDefinition } from '@pluxel/core/toolchain'
import { Result } from '@pluxel/core/better-result'
import { Type } from '@pluxel/commands/typebox'
import { Commands, defineCommandSpec, definePluginCommands } from '@pluxel/commands/pluxel'
import { permContext } from '@pluxel/services/permissions'
export class Weather extends BasePlugin {
	init() {
		this.ctx.service(Commands).register(weatherCommands.forecast, (_input, { caller, signal }) => {
			if (caller.subjectKey !== 'user:weather' || caller.signal !== signal) throw new Error('Invalid call context')
			return Result.ok(18)
		})
	}
}
Plugin()(Weather)
__setPluginDefinition(Weather, { abiVersion: ${PLUGIN_LOWERING_ABI_VERSION}, kind: 'plugin',
	definition: { entry: { kind: 'source-entry', sourceSpace: 'weather-test', path: 'weather.mjs' }, exportName: 'Weather' },
})
const weatherRef = __definePluginRef({ abiVersion: ${PLUGIN_LOWERING_ABI_VERSION}, definition: Weather.definitionAddress() })
const weatherCommands = definePluginCommands(weatherRef, {
	forecast: defineCommandSpec({
		description: 'Forecast a city.', input: Type.Object({ city: Type.String() }), output: Type.Number(),
		cli: { positionals: ['city'] }, annotations: { effect: 'read' }, context: { caller: permContext },
	}),
})`,
)
await writeFile(
	join(root, 'app.ts'),
	`import { defineHostApplication, plugin } from '@pluxel/host'
import { commands } from '@pluxel/commands/pluxel'
import { Weather } from './dist/weather.mjs'
export default defineHostApplication(({ bindings }) => ({
	services: [commands()], plugins: bindings.weather ? [plugin(Weather, { autoStart: true })] : [],
	document: 'session'
}))`,
)

async function openVite(weather) {
	const server = await createServer({
		root,
		configFile: false,
		cacheDir: join(root, weather ? '.cache-weather' : '.cache-empty'),
		server: { host: '127.0.0.1', port: 0 },
		logLevel: 'error',
		plugins: vitePreset({ entry: 'app.ts', scripts: true, bindings: { weather } }),
	})
	resources.defer(() => server.close())
	await server.listen()
	return server
}
const weatherServer = await openVite(true)
const selection = { root, profile }
const {
	instances: [first],
} = await listHosts(selection)
assert.ok(first)
await openVite(false)
const { instances } = await listHosts(selection)
assert.equal(instances.length, 2)
const second = instances.find((instance) => instance.instanceId !== first.instanceId)
const local = (instance) =>
	runScript({ target: { ...selection, instance: instance.instanceId }, file })
await assert.rejects(runScript({ target: selection, file }), (error) => {
	assert.equal(error.code, 'ambiguous_instance')
	assert.deepEqual(
		new Set(error.failure.candidates.map((item) => item.instanceId)),
		new Set(instances.map((item) => item.instanceId)),
	)
	return true
})
const weather = await local(first)
assert.equal(weather.run.state, 'succeeded', JSON.stringify(weather.run))
assert.equal(weather.run.instanceId, first.instanceId)
assert.deepEqual(
	weather.run.value.descriptors.map(({ name, definition }) => [name, definition.exportName]),
	[['forecast', 'Weather']],
)
assert.deepEqual(weather.run.value.descriptors[0].requiredContexts, ['permissions.context'])
const forecast = await runScript({
	target: { ...selection, instance: first.instanceId },
	file: localCheckFile,
})
assert.equal(forecast.run.state, 'succeeded', JSON.stringify(forecast.run))
assert.equal(forecast.run.value, 18)
const empty = await local(second)
assert.equal(empty.run.state, 'succeeded', JSON.stringify(empty.run))
assert.equal(empty.run.instanceId, second.instanceId)
assert.deepEqual(empty.run.value.descriptors, [])
assert.deepEqual(await getScriptResult(weather.receipt), weather)

await writeFile(
	join(root, 'deployed.mjs'),
	`import { defineHostApplication, plugin } from '@pluxel/host'
import { listenElysia } from '@pluxel/services/elysia/node'
import { servicesPreset } from '@pluxel/services/preset'
import { Commands } from '@pluxel/commands/pluxel'
import { createPermContext, permContext } from '@pluxel/services/permissions'
import { Weather } from './dist/weather.mjs'
export default defineHostApplication(async startup => ({
	plugins: [plugin(Weather, { autoStart: true })],
	services: await servicesPreset(startup, { workbench: false, managementHttp: { scripts: true } }),
	document: 'session',
	async launch({ host }) {
		const { ctx } = host
		const signal = new AbortController().signal
${exerciseForecast}
		const listener = await listenElysia(host, {hostname:'127.0.0.1', port:0})
		process.send('http://127.0.0.1:' + listener.address.port)
	}
}))`,
)
const launcher = join(root, 'serve.mjs')
await writeFile(
	launcher,
	`import { runHostApplication } from '@pluxel/host'
import { serviceSharedPackages } from '@pluxel/services/sources'
const host = await runHostApplication('./deployed.mjs', {
	startup: { root: process.cwd(), mode:'production', env:{}, bindings:{} },
	sharedPackages: serviceSharedPackages,
})
if (process.connected) process.once('disconnect', () => host.close())
else await host.close()`,
)
const child = fork(launcher, { cwd: root, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
const exited = once(child, 'exit')
resources.defer(async () => {
	if (child.connected) child.disconnect()
	await exited
})
const [endpoint] = await Promise.race([
	once(child, 'message'),
	exited.then(([code]) => {
		throw new Error('Node Host exited before serving: ' + code)
	}),
])
const uploaded = await runScript({ target: { endpoint }, file })
assert.equal(uploaded.run.state, 'succeeded', JSON.stringify(uploaded.run))
assert.deepEqual(uploaded.run.value, weather.run.value)
assert.deepEqual(await getScriptResult(uploaded.receipt), uploaded)

await weatherServer.close()
await assert.rejects(getScriptResult(weather.receipt), {
	code: 'dev_unavailable',
	receipt: weather.receipt,
})
assert.deepEqual(await getScriptResult(empty.receipt), empty)
console.log('COMMAND_SCRIPT_PUBLICATION_SMOKE_OK')
