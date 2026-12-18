import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { controlHmr, listHosts, runScript } from '@pluxel/agent-sdk'
import { hostVite } from '@pluxel/host-vite'
import { nodeArtifacts } from '@pluxel/services/node/vite'
import { serviceSingletons } from '@pluxel/services/vite'
import { createServer } from 'vite'

const require = createRequire(import.meta.url)
const toolchain = createRequire(require.resolve('@pluxel/rolldown/package.json'))
const workspace = await mkdtemp(join(tmpdir(), 'pluxel-node-hmr-'))
const root = join(workspace, 'app')
const localized = join(workspace, 'worker-package')
const target = { root }
const script = join(root, 'read.ts')
const messages = join(localized, 'messages/en.json')
const state = { starts: [], outputs: [], gate: undefined, rejectSetup: false }
globalThis.__nodeArtifactHmr = state
let server

const neighbor = (text) => `
import { BasePlugin, Plugin } from '@pluxel/core'
@Plugin()
export class Neighbor extends BasePlugin {
	value() { return ${JSON.stringify(text)} }
}
`
const worker = (text) => `
import { parentPort } from 'node:worker_threads'
import { label } from '#i18n/messages'
parentPort.postMessage(label() + ${JSON.stringify(text)})
parentPort.on('message', () => {})
`
const fixture = {
	'pnpm-workspace.yaml': 'packages: [app, worker-package]\n',
	'package.json': '{"private":true}',
	'app/package.json': '{"name":"fixture-app","type":"module"}',
	'app/tsconfig.json': JSON.stringify({
		compilerOptions: {
			module: 'ESNext',
			moduleResolution: 'Bundler',
			target: 'ESNext',
			experimentalDecorators: true,
			skipLibCheck: true,
			strict: true,
			types: ['node'],
			typeRoots: [dirname(dirname(require.resolve('@types/node/package.json')))],
		},
	}),
	'app/app.ts': `
import { defineHostApplication } from '@pluxel/host'
import { nodeModules } from '@pluxel/services/node'
export default defineHostApplication(() => ({
	name: 'worker-hmr',
	services: [nodeModules()],
	sources: [{ directory: './entries', include: ['*.entry.ts'] }],
	externalPlugins: ${JSON.stringify(
		['Probe', 'Neighbor'].map((name) => ({
			target: {
				definition: {
					entry: {
						kind: 'source-entry',
						sourceSpace: 'app',
						path: `entries/${name.toLowerCase()}.entry.ts`,
					},
					exportName: name,
				},
				variant: 'default',
			},
			autoStart: true,
		})),
	)},
}))
`,
	'app/entries/probe.entry.ts': `
import { BasePlugin, Plugin } from '@pluxel/core'
import { defineNodeModule, NodeModules } from '@pluxel/services/node'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'

const module = defineNodeModule({ moduleUrl: import.meta.url, entry: './worker.ts' })
const state = (globalThis as unknown as {
	__nodeArtifactHmr: { starts: string[], outputs: string[], gate?: Promise<void>, rejectSetup: boolean }
}).__nodeArtifactHmr

@Plugin()
export class Probe extends BasePlugin {
	private output = ''
	private url = ''
	async init() {
		await this.ctx.service(NodeModules).use(module, async (url) => {
			state.starts.push(url.href)
			await state.gate
			if (state.rejectSetup) throw new Error('rejected worker setup')
			const worker = new Worker(url)
			try {
				const [message] = await once(worker, 'message')
				this.output = String(message)
				this.url = url.href
				state.outputs.push(this.output)
			} catch (error) {
				await worker.terminate()
				throw error
			}
			return async () => { await worker.terminate() }
		})
	}
	read() { return { output: this.output, url: this.url } }
}
`,
	'app/entries/neighbor.entry.ts': neighbor('before'),
	'app/entries/worker.ts': "import '@fixture/localized-worker'",
	'app/read.ts': `
import type { Script } from '@pluxel/agent-sdk/host'
import { Probe } from './entries/probe.entry'
import { Neighbor } from './entries/neighbor.entry'
export default (async (sdk) => ({
	...(await sdk.plugin(Probe).instance()).instance.read(),
	neighbor: (await sdk.plugin(Neighbor).instance()).instance.value(),
})) satisfies Script
`,
	'worker-package/package.json': JSON.stringify({
		name: '@fixture/localized-worker',
		type: 'module',
		exports: './worker.ts',
		imports: {
			'#i18n': './.pluxel/i18n/index.js',
			'#i18n/messages': './.pluxel/i18n/messages.js',
		},
	}),
	'worker-package/project.inlang/settings.json': JSON.stringify({
		baseLocale: 'en',
		locales: ['en'],
		modules: ['./message-format.mjs'],
		'plugin.inlang.messageFormat': { pathPattern: './messages/{locale}.json' },
	}),
	'worker-package/message-format.mjs': await readFile(
		toolchain.resolve('@inlang/plugin-message-format'),
	),
	'worker-package/messages/en.json': '{"label":"first"}',
	'worker-package/worker.ts': worker(':one'),
}

async function describe() {
	const { instances } = await listHosts(target)
	assert.equal(instances.length, 1)
	return instances[0]
}

const lastWriteByFile = new Map()

async function observe(file, content) {
	// Chokidar v5 throttles duplicate EV.CHANGE events per path for 50ms. Wait past that window
	// when a fast artifact-only apply (<50ms) immediately precedes another write to the same file.
	const lastWrite = lastWriteByFile.get(file)
	if (lastWrite !== undefined) {
		const waitMs = 75 - (Date.now() - lastWrite)
		if (waitMs > 0) await delay(waitMs)
	}
	const { hmr } = await describe()
	await writeFile(file, content)
	lastWriteByFile.set(file, Date.now())
	const deadline = Date.now() + 8_000
	while (Date.now() < deadline) {
		const current = await describe()
		if (current.hmr.observedRevision > hmr.observedRevision) return current
		await delay(25)
	}
	assert.fail(`No update observed for ${file}: ${JSON.stringify(await describe())}`)
}

async function action(name) {
	const res = await controlHmr({ target, action: name })
	return res.run
}

async function read() {
	const res = await runScript({ target, file: script })
	return res.run
}

async function readWorker(output, expectedNeighbor) {
	const run = await read()
	assert.equal(run.state, 'succeeded', JSON.stringify(run))
	assert.equal(run.value.output, output)
	assert.equal(run.value.neighbor, expectedNeighbor)
	return run.value.url
}

try {
	for (const [file, content] of Object.entries(fixture)) {
		const path = join(workspace, file)
		await mkdir(dirname(path), { recursive: true })
		await writeFile(path, content)
	}
	const scope = join(workspace, 'node_modules/@pluxel')
	await mkdir(scope, { recursive: true })
	for (const name of ['host', 'core', 'agent-sdk', 'services']) {
		await symlink(
			dirname(require.resolve(`@pluxel/${name}/package.json`)),
			join(scope, name),
			'dir',
		)
	}
	const workers = join(workspace, 'node_modules/@fixture')
	await mkdir(workers)
	await symlink(localized, join(workers, 'localized-worker'), 'dir')

	server = await createServer({
		root,
		configFile: false,
		logLevel: 'silent',
		server: { port: 0, host: '127.0.0.1' },
		plugins: [
			serviceSingletons(),
			...hostVite({ entry: 'app.ts', scripts: true }),
			nodeArtifacts(),
		],
	})
	await server.listen()
	const first = await readWorker('first:one', 'before')
	const paused = await action('pause')
	assert.equal(paused.state, 'succeeded')

	// A pure worker catalog edit takes the artifact-only path.
	await observe(messages, '{"label":"second"}')
	const appliedSecond = await action('apply')
	assert.equal(appliedSecond.state, 'succeeded')
	assert.equal(state.starts.length, 2)
	const second = state.starts[1]
	assert.equal(state.outputs.at(-1), 'second:one')
	assert.notEqual(second, first)

	await observe(messages, '{"label":')
	const failed = await action('apply')
	assert.equal(failed.state, 'failed')
	assert.match(JSON.stringify(failed), /Failed to compile/)
	assert.deepEqual(state.starts, [first, second])
	assert.deepEqual(state.outputs, ['first:one', 'second:one'])
	const pendingAfterFail = await read()
	assert.equal(pendingAfterFail.error?.code, 'hmr_pending')

	await observe(join(root, 'entries/neighbor.entry.ts'), neighbor('after'))
	await observe(messages, '{"label":"final"}')
	await observe(join(localized, 'worker.ts'), worker(':two'))
	const cache = join(root, '.pluxel/plugin-artifacts/node')
	const count = async () => {
		const entries = await readdir(cache, { recursive: true })
		return entries.filter((file) => file.endsWith('.mjs')).length
	}
	assert.equal(await count(), 2)
	const pendingBeforeApply = await read()
	assert.equal(pendingBeforeApply.error?.code, 'hmr_pending')
	assert.deepEqual(state.starts, [first, second])

	const gate = Promise.withResolvers()
	state.gate = gate.promise
	let applied = false
	const applying = action('apply').finally(() => {
		applied = true
	})
	try {
		const deadline = Date.now() + 10_000
		while (state.starts.length < 3 && Date.now() < deadline) await delay(25)
		assert.equal(state.starts.length, 3, JSON.stringify(await describe()))
		assert.equal(applied, false)
		const pendingInFlight = await read()
		assert.equal(pendingInFlight.error?.code, 'hmr_pending')
		assert.deepEqual(state.outputs, ['first:one', 'second:one'])
	} finally {
		gate.resolve()
		await applying
	}
	const result = await applying
	assert.equal(result.state, 'succeeded', JSON.stringify(result))
	assert.equal(result.value.hmr.mode, 'paused')
	assert.deepEqual(result.value.hmr.pending, { files: 0, full: false })
	assert.equal(state.outputs.at(-1), 'final:two')
	assert.equal(state.starts.length, 3)
	assert.equal(await count(), 3)

	// Prepared bytes can be reused when settling a failed consumer is retried.
	state.rejectSetup = true
	await observe(join(localized, 'worker.ts'), worker(':three'))
	const failedSetup = await action('apply')
	assert.equal(failedSetup.state, 'failed')
	const pendingRetry = await read()
	assert.equal(pendingRetry.error?.code, 'hmr_pending')
	assert.equal(state.outputs.at(-1), 'final:two')
	const attempted = state.starts.at(-1)
	state.rejectSetup = false
	const retriedApply = await action('apply')
	assert.equal(retriedApply.state, 'succeeded')
	assert.equal(await readWorker('final:three', 'after'), attempted)
	assert.equal(await count(), 4)
	assert.equal(
		await readFile(join(localized, 'package.json'), 'utf8'),
		fixture['worker-package/package.json'],
	)
	console.log('NODE_ARTIFACT_HMR_OK')
} finally {
	await server?.close()
	await rm(workspace, { recursive: true, force: true })
}
