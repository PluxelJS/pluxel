import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'
import { pluginDefinitionIndexKey, type PluginConstructor } from '@pluxel/core'
import { createHostVitePipeline } from '@pluxel/rolldown/internal/vite'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { createServer } from 'vite'
import { expect, it } from 'vitest'
import {
	CONTROL_WORKER_BOOTSTRAP,
	captureHostPluginControlInputs,
	emptyHostPluginControls,
	prepareHostPluginControls,
} from '../src/control'
import {
	collectHostImportFiles,
	hostEnvironment,
	HOST_VITE_ENVIRONMENT,
	importHostModule,
	invalidateHostModule,
} from '../src/environment'
import { invalidateHostChangedModules } from '../src/invalidation'
import { hostViteSingletons } from '../src/singletons'

it.each(['success', 'abort'])('drains an unreferenced compiler process on %s', async (mode) => {
	await using fixture = await createDiskFixture({
		'control.mjs': `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { parentPort } from 'node:worker_threads'
export async function generatePluginControl({ marker, mode, signal }) {
	const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
	child.once('close', () => writeFileSync(marker, 'closed'))
	child.unref()
	if (mode === 'abort') {
		parentPort.postMessage('started')
		await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
		signal.throwIfAborted()
	}
	return 'ready'
}
`,
	})
	const marker = fixture.getPath('marker')
	const worker = new Worker(CONTROL_WORKER_BOOTSTRAP, {
		eval: true,
		workerData: {
			controlModuleUrl: pathToFileURL(fixture.getPath('control.mjs')).href,
			input: { marker, mode },
		},
	})
	try {
		if (mode === 'abort') {
			assert.deepEqual(await once(worker, 'message'), ['started'])
			worker.postMessage('abort', [])
		}
		const [reply] = await once(worker, 'message')
		expect(reply).toMatchObject(
			mode === 'abort'
				? { ok: false, error: { name: 'AbortError' } }
				: { ok: true, result: 'ready' },
		)
		expect(await readFile(marker, 'utf8')).toBe('closed')
	} finally {
		await worker.terminate()
	}
})

it('binds app imports and independent Plugin sources to the evaluated definitions', async () => {
	const original = `
import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
import type { Payload } from './payload.ts'
const schema = {
	'~standard': {
		version: 1 as const,
		vendor: 'control-fixture',
		types: undefined as { input: { count?: number }; output: { count: number } } | undefined,
		validate(value: unknown) {
			const count = (value as { count?: number } | undefined)?.count ?? 2
			return { value: { count } }
		},
	},
}
@Plugin()
export class Owner extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { config: schema }
	private readonly config = this.$use.config(schema)
	value(input: Payload): Payload { return input }
	count() { return this.config.count }
}
`
	await using fixture = await createDiskFixture({
		'package.json': JSON.stringify({ name: 'control-fixture', type: 'module' }),
		'tsconfig.json': JSON.stringify({
			// An application checks these Plugins against the framework's published declarations.
			compilerOptions: {
				target: 'ES2024',
				module: 'ESNext',
				moduleResolution: 'bundler',
				experimentalDecorators: true,
				skipLibCheck: true,
				strict: true,
				types: ['node'],
			},
		}),
		'entry.ts': "export { Sibling } from './sibling.ts'\n",
		'owner.ts': original,
		'payload.ts': 'export interface Payload { id: string }\n',
		'sibling.ts': `
import { BasePlugin, Plugin } from '@pluxel/core'
@Plugin()
export class Sibling extends BasePlugin {
	value(input: string): string { return input }
}
`,
	})
	const directory = fixture.path
	for (const [name, from] of [
		['@pluxel/core', '../../core'],
		['@types/node', '../../../node_modules/@types/node'],
	]) {
		const target = resolve(directory, 'node_modules', name)
		await mkdir(dirname(target), { recursive: true })
		await symlink(resolve(import.meta.dirname, from), target, 'dir')
	}
	const entry = fixture.getPath('entry.ts')
	const owner = fixture.getPath('owner.ts')
	const payload = fixture.getPath('payload.ts')
	const pipeline = createHostVitePipeline({
		root: directory,
		environment: HOST_VITE_ENVIRONMENT,
	})
	const server = await createServer({
		root: directory,
		configFile: false,
		logLevel: 'silent',
		server: { middlewareMode: true, watch: null },
		plugins: [hostEnvironment(), hostViteSingletons(), ...pipeline.plugins],
	})
	try {
		const { Sibling } = await importHostModule<{ Sibling: PluginConstructor }>(server, entry)
		const first = await importHostModule<{ Owner: PluginConstructor }>(server, owner)
		const key = pluginDefinitionIndexKey(first.Owner.definitionAddress())
		const siblingKey = pluginDefinitionIndexKey(Sibling.definitionAddress())
		const prepare = (Owner: PluginConstructor, previous = emptyHostPluginControls()) =>
			prepareHostPluginControls({
				server,
				entry,
				plugins: [Owner, Sibling],
				semantics: pipeline.semantics,
				previous,
			})
		const prepared = await prepare(first.Owner)
		const before = prepared.metadata.get(key)
		const siblingBefore = prepared.metadata.get(siblingKey)
		assert(
			before?.state === 'available',
			before?.state === 'unavailable' ? before.message : 'Missing owner controls',
		)
		expect(before.format).toBe(3)
		expect(before.forkable).toBe(false)
		assert(
			siblingBefore?.state === 'available',
			siblingBefore?.state === 'unavailable' ? siblingBefore.message : 'Missing sibling controls',
		)
		expect(prepared.owners.get(payload)).toEqual(new Set([owner]))
		expect(prepared.owners.get(owner)).toEqual(new Set([owner]))

		await writeFile(payload, 'export interface Payload { id: number }\n')
		const cached = await prepare(first.Owner, prepared)
		expect(cached.metadata.get(key)).toMatchObject({
			state: 'unavailable',
			reason: 'source_changed',
			message: expect.stringContaining('declaration changed without definition replacement'),
		})

		invalidateHostChangedModules({
			server,
			changes: [...prepared.owners.get(payload)!].map((file) => ({ file, allowMissing: false })),
			applicationFiles: collectHostImportFiles(server, entry),
			recoverMissingImports: false,
		})
		const second = await importHostModule<{ Owner: PluginConstructor }>(server, owner)
		expect(second.Owner).not.toBe(first.Owner)
		const currentEntry = await importHostModule<{ Sibling: PluginConstructor }>(server, entry)
		expect(currentEntry.Sibling).toBe(Sibling)
		const replaced = await prepare(second.Owner, prepared)
		const after = replaced.metadata.get(key)
		assert(
			after?.state === 'available',
			after?.state === 'unavailable' ? after.message : 'Missing replacement controls',
		)
		expect(after.contracts.instance).not.toBe(before.contracts.instance)
		expect(after.contracts.config).toBe(before.contracts.config)
		expect(replaced.metadata.get(siblingKey)).toMatchObject({
			state: 'available',
			contracts: siblingBefore.contracts,
		})

		await writeFile(owner, original.replace('return input', 'throw new Error("disk differs")'))
		const stale = await prepare(second.Owner, replaced)
		expect(stale.metadata.get(key)).toMatchObject({
			state: 'unavailable',
			reason: 'source_changed',
			message: expect.stringContaining('evaluated Plugin input cannot be matched'),
		})

		// Restore owner source, verify pre-captured immutable inputs survive runner invalidation
		// and abort signals reject rather than poisoning metadata.
		await writeFile(owner, original)
		invalidateHostModule(server, owner)
		const third = await importHostModule<{ Owner: PluginConstructor }>(server, owner)
		const captured = captureHostPluginControlInputs({
			server,
			entry,
			plugins: [third.Owner, Sibling],
			semantics: pipeline.semantics,
		})
		invalidateHostModule(server, owner)
		const fromCaptured = await prepareHostPluginControls({
			captured,
			previous: emptyHostPluginControls(),
		})
		expect(fromCaptured.metadata.get(key)).toMatchObject({ state: 'available' })

		// Retained watches from a failed analysis may be missing newly added owners.
		expect(stale.owners.get(payload)).toEqual(new Set([owner]))
		invalidateHostChangedModules({
			server,
			changes: [{ file: payload, type: 'update', allowMissing: false }],
			controls: stale,
			applicationFiles: collectHostImportFiles(server, entry),
			recoverMissingImports: false,
		})
		const refreshed = await importHostModule<{ Sibling: PluginConstructor }>(server, entry)
		expect(refreshed.Sibling).not.toBe(Sibling)

		const aborted = new AbortController()
		aborted.abort(new Error('superseded-revision'))
		await expect(
			prepareHostPluginControls({
				captured,
				previous: emptyHostPluginControls(),
				signal: aborted.signal,
			}),
		).rejects.toThrow('superseded-revision')
	} finally {
		await server.close()
	}
}, 30_000)

it('defers control generation until requested, pins paused snapshots and tracks type-only inputs', async () => {
	const ownerSource = (version: number) => `
import { BasePlugin, Plugin } from '@pluxel/core'
import type { Payload } from './payload.ts'
@Plugin()
export class Owner extends BasePlugin {
	readonly version = ${version}
	value(input: Payload): Payload { return input }
	${version === 1 ? 'first' : version === 2 ? 'second' : 'third'}(): number { return this.version }
}
`
	const require = createRequire(import.meta.url)
	const hostViteUrl = new URL('../dist/index.mjs', import.meta.url).href
	const coreUrl = new URL('../../core/dist/index.mjs', import.meta.url).href
	const scriptControlUrl = new URL('./script-control.fixture.mjs', import.meta.url).href
	const viteUrl = import.meta.resolve('vite')
	const nodeTypesRoot = dirname(dirname(require.resolve('@types/node/package.json')))
	await using fixture = await createDiskFixture({
		'package.json': JSON.stringify({ name: 'async-control-hmr-fixture', type: 'module' }),
		'tsconfig.json': JSON.stringify({
			compilerOptions: {
				target: 'ES2024',
				module: 'ESNext',
				moduleResolution: 'bundler',
				preserveSymlinks: true,
				experimentalDecorators: true,
				allowImportingTsExtensions: true,
				noEmit: true,
				skipLibCheck: true,
				strict: true,
				types: ['node'],
				typeRoots: [nodeTypesRoot],
				lib: ['ESNext', 'DOM'],
			},
			include: ['*.ts'],
		}),
		'payload.ts': 'export interface Payload { id: string }\n',
		'owner.ts': ownerSource(1),
		'inferred.ts': `
import { BasePlugin, Plugin } from '@pluxel/core'
import type { Payload } from './payload.ts'
@Plugin()
export class Inferred extends BasePlugin {
	id() { return ({} as Payload).id }
}
`,
		'unrelated.ts': "Reflect.set(globalThis, 'unrelatedModule', {})\n",
		'app.ts': `
import './unrelated.ts'
import { defineApplication, plugin } from '@pluxel/host'
import { Owner } from './owner.ts'
import { Inferred } from './inferred.ts'
export default defineApplication(() => ({
	name: 'async-control-fixture',
	plugins: [plugin(Owner, { autoStart: true }), plugin(Inferred)],
}))
`,
	})
	const directory = fixture.path
	for (const [name, from] of [
		['@pluxel/core', '../../core'],
		['@pluxel/host', '../../host'],
		['@pluxel/agent-sdk', '../../agent-sdk'],
	]) {
		const target = resolve(directory, 'node_modules', name)
		await mkdir(dirname(target), { recursive: true })
		await symlink(resolve(import.meta.dirname, from), target, 'dir')
	}
	const driverFile = fixture.getPath('driver.mjs')
	await writeFile(
		driverFile,
		`
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { formatPluginDefinitionReference } from ${JSON.stringify(coreUrl)}
import { hostVite } from ${JSON.stringify(hostViteUrl)}
import { createServer } from ${JSON.stringify(viteUrl)}
import { openProjectControl } from ${JSON.stringify(scriptControlUrl)}

const root = ${JSON.stringify(directory)}
const ownerFile = resolve(root, 'owner.ts')
const payloadFile = resolve(root, 'payload.ts')
const ownerSource = (version) => \`
import { BasePlugin, Plugin } from '@pluxel/core'
import type { Payload } from './payload.ts'
@Plugin()
export class Owner extends BasePlugin {
	readonly version = \${version}
	value(input: Payload): Payload { return input }
	\${version === 1 ? 'first' : version === 2 ? 'second' : 'third'}(): number { return this.version }
}
\`

const errors = []
let activeHost
const server = await createServer({
	root,
	configFile: false,
	server: { port: 0, host: '127.0.0.1' },
	plugins: [
		...hostVite({ entry: 'app.ts', scripts: true }),
		{
			name: 'test:inspect',
			api: {
				pluxelHost: {
					attach({ host }) {
						activeHost = host
						return {
							tracks: () => false,
							async prepareCandidate() {
								return { commit() {}, rollback() {} }
							},
						}
					},
				},
			},
		},
	],
	customLogger: {
		hasWarned: false,
		info() {},
		warn() {},
		warnOnce() {},
		clearScreen() {},
		hasErrorLogged() { return false },
		error(message, details) { errors.push(details?.error?.stack ?? message) },
	},
})
let client
try {
	await server.listen()
	assert.deepEqual(errors, [])
	const discovery = resolve(root, '.pluxel/dev-console')
	const [record] = await readdir(discovery)
	const instance = JSON.parse(await readFile(resolve(discovery, record), 'utf8'))
	client = await openProjectControl(instance)

	const readSnapshot = async () => {
		const index = await client.materials()
		const selected = index.definitions.find(({ definition }) => definition.exportName === 'Owner')
		assert.ok(
			selected,
			JSON.stringify({
				index,
				errors,
				entries: activeHost?.catalog().entries.map((entry) => entry.provenance.control),
			}),
		)
		const readJson = async (path) => {
			const buffers = []
			let offset = 0
			for (;;) {
				const chunk = await client.materialFile({ snapshot: selected.snapshot, path, offset })
				buffers.push(Buffer.from(chunk.data, 'base64'))
				if (chunk.done) break
				offset = chunk.nextOffset
			}
			return JSON.parse(Buffer.concat(buffers).toString('utf8'))
		}
		const [manifest, catalog] = await Promise.all([
			readJson('manifest.json'),
			readJson('catalog.json'),
		])
		const reference = formatPluginDefinitionReference(selected.definition)
		const ownerManifest = manifest.definitions.find(
			(row) => formatPluginDefinitionReference(row.definition) === reference,
		)
		const ownerCatalog = catalog.find(
			(row) => row.kind === 'plugin' && row.reference === reference,
		)
		assert.ok(ownerManifest, JSON.stringify(manifest))
		assert.ok(ownerCatalog, JSON.stringify(catalog))
		return {
			snapshot: selected.snapshot,
			contract: ownerManifest.contracts.instance,
			inferred: manifest.definitions.find((row) => row.definition.exportName === 'Inferred').contracts.instance,
			members: ownerCatalog.members,
		}
	}

	const describeHmr = async () => (await client.describe()).hmr
	const waitForObserved = async (change) => {
		const before = (await describeHmr()).observedRevision
		await change()
		const deadline = Date.now() + 10_000
		while (Date.now() < deadline) {
			if ((await describeHmr()).observedRevision > before) return
			await delay(15)
		}
		throw new Error('Expected watcher to observe file edit')
	}
	const runControl = async (action) => {
		const accepted = await client.control({ runId: randomUUID(), action })
		const deadline = Date.now() + 20_000
		while (Date.now() < deadline) {
			const result = await client.result(accepted.runId)
			if (result.state === 'succeeded' || result.state === 'failed') return result
			await delay(15)
		}
		throw new Error(\`control(\${action}) timed out\`)
	}
	const waitAutoSettled = async () => {
		const deadline = Date.now() + 10_000
		while (Date.now() < deadline) {
			const hmr = await describeHmr()
			if (hmr.mode === 'auto' && !hmr.running && hmr.pending.files === 0) return
			await delay(15)
		}
		throw new Error('Expected auto HMR to settle')
	}

	// Starting the console, pausing and applying source do not request TypeScript emit.
	const published = () => activeHost.catalog().entries.some(entry => entry.provenance.control?.state === 'available')
	assert.equal((await runControl('pause')).state, 'succeeded')
	assert.equal(published(), false)
	await waitForObserved(() => writeFile(ownerFile, ownerSource(2)))
	assert.equal((await runControl('apply')).state, 'succeeded')
	assert.equal(published(), false)
	await waitForObserved(() => writeFile(ownerFile, ownerSource(1)))
	await assert.rejects(client.materials(), /pending/i)
	assert.equal((await runControl('apply')).state, 'succeeded')
	assert.equal(published(), false)
	assert.equal((await runControl('resume')).state, 'succeeded')
	const revision = activeHost.catalog().revision
	const [initial, parallel] = await Promise.all([readSnapshot(), readSnapshot()])
	assert.equal(published(), true)
	assert.deepEqual(parallel, initial)
	assert.equal(activeHost.catalog().revision, revision + 1)
	assert.ok(initial.members.includes('first'), JSON.stringify(initial))

	// Pause -> broken edit -> rejected apply retains v1 snapshot cleanly.
	assert.equal((await runControl('pause')).state, 'succeeded')
	await waitForObserved(() => writeFile(ownerFile, 'export const broken = ;'))
	assert.equal((await runControl('apply')).state, 'failed')
	const retained = await readSnapshot()
	assert.equal(retained.snapshot, initial.snapshot)
	assert.ok(retained.members.includes('first'))

	// Valid v2 edit -> apply -> immediate unapplied v3 edit while paused must NOT mutate materials().
	await waitForObserved(() => writeFile(ownerFile, ownerSource(2)))
	assert.equal((await runControl('apply')).state, 'succeeded')
	await waitForObserved(() => writeFile(ownerFile, ownerSource(3)))
	const appliedV2 = await readSnapshot()
	assert.notEqual(appliedV2.snapshot, initial.snapshot)
	assert.ok(appliedV2.members.includes('second'), JSON.stringify(appliedV2))
	assert.ok(!appliedV2.members.includes('first'))
	assert.ok(!appliedV2.members.includes('third'))

	// Resume -> auto applies v3 -> type-only payload.ts edit invalidates Owner and updates contract!
	assert.equal((await runControl('resume')).state, 'succeeded')
	await waitAutoSettled()
	assert.equal((await runControl('pause')).state, 'succeeded')
	assert.equal(published(), false)
	assert.equal((await runControl('resume')).state, 'succeeded')
	const beforeTypeEdit = await readSnapshot()
	const unrelated = globalThis.unrelatedModule
	assert.ok(unrelated)
	assert.ok(beforeTypeEdit.members.includes('third'), JSON.stringify(beforeTypeEdit))
	await waitForObserved(() => writeFile(payloadFile, 'export interface Payload { id: number }\\n'))
	await waitAutoSettled()
	const afterTypeEdit = await readSnapshot()
	assert.notEqual(afterTypeEdit.contract, beforeTypeEdit.contract)
	assert.notEqual(afterTypeEdit.inferred, beforeTypeEdit.inferred)
	assert.equal(globalThis.unrelatedModule, unrelated)
	console.log('ASYNC_DEV_HMR_CONTROL_OK')
} finally {
	client?.[Symbol.dispose]()
	await server.close()
}
`,
	)
	const result = await promisify(execFile)(process.execPath, [driverFile], { timeout: 50_000 })
	expect(result.stdout).toContain('ASYNC_DEV_HMR_CONTROL_OK')
}, 60_000)
