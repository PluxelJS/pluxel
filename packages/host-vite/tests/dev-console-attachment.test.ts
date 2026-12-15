import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { createHost } from '@pluxel/host'
import { installHostControlPreparation } from '@pluxel/host/internal'
import type { ViteDevServer } from 'vite'
import { afterEach, expect, it, vi } from 'vitest'
import { attachProjectScripts } from '../src/console/attachment'
import type { RunExecution, ScriptSubmission } from '@pluxel/host/internal/agent/runtime'

const mocked = vi.hoisted(() => ({
	execute: undefined as
		| undefined
		| ((input: ScriptSubmission, run: RunExecution) => Promise<unknown>),
	materials: undefined as undefined | (() => Promise<unknown>),
	script: vi.fn(),
	load: vi.fn(async () => {}),
	inputs: new Map<string, string>(),
}))
vi.mock('../src/environment', () => ({
	collectHostImportFiles: (): string[] => [],
	collectHostEvaluatedInputs: () => new Map(mocked.inputs),
	importHostModule: async () => {
		await mocked.load()
		return { default: mocked.script }
	},
	invalidateHostModuleGraphFiles: vi.fn(),
	invalidateHostModule: vi.fn(),
}))
vi.mock('../src/console/server', () => ({
	startProjectScriptServer: async (options: {
		execute: typeof mocked.execute
		materials?: typeof mocked.materials
	}) => {
		mocked.execute = options.execute
		mocked.materials = options.materials
		return { close: async () => {}, executor: { abortScripts: vi.fn() } }
	},
}))
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
	for (const close of cleanup.splice(0).toReversed()) await close()
	vi.clearAllMocks()
	mocked.inputs.clear()
})

async function fixture(
	source = 'export default () => null',
	extraOptions: { ensureControlsReady?: () => Promise<void> } = {},
) {
	const root = await mkdtemp(resolve(tmpdir(), 'px-console-scope-'))
	cleanup.push(() => rm(root, { recursive: true, force: true }))
	const file = resolve(root, 'script.ts')
	await writeFile(file, source)
	mocked.inputs.set(file, source)
	const application = await createHost({ plugins: [] })
	cleanup.push(() => application.close())
	if (extraOptions.ensureControlsReady)
		installHostControlPreparation(application.ctx, extraOptions.ensureControlsReady)
	const host = { ctx: application.ctx, epoch: 'first' }
	const attachment = await attachProjectScripts({
		server: { config: { root } } as ViteDevServer,
		getHost: () => ({ ...host }),
		prepare: async () => {},
	})
	cleanup.push(() => attachment.close())
	const controller = new AbortController()
	const run: RunExecution = {
		signal: controller.signal,
		phase: vi.fn(),
		hostEpoch: vi.fn(),
		revision: vi.fn(),
		cleanupFailure: vi.fn(),
	}
	const execute = () =>
		mocked.execute!(
			{
				runId: 'run',
				code: {
					kind: 'project',
					file,
					sourceHash: createHash('sha256').update(source).digest('hex'),
					exportName: 'default',
				},
			},
			run,
		)
	return { host, run, execute }
}

it('runs source scripts without demanding any control materials or official services', async () => {
	const prepare = vi.fn(async () => {})
	const current = await fixture(undefined, { ensureControlsReady: prepare })
	mocked.script.mockImplementation(async (sdk, run) => {
		const plugins = await sdk.plugins.list()
		return {
			plugins: plugins.nodes,
			logger: typeof sdk.ctx.logger.info,
			signal: run.signal === current.run.signal,
		}
	})
	expect(await current.execute()).toEqual({
		plugins: [],
		logger: 'function',
		signal: true,
	})
	expect(current.run.revision).toHaveBeenCalledTimes(2)
	expect(prepare).not.toHaveBeenCalled()
})

it('rejects replacement during module loading before running the script', async () => {
	const loading = Promise.withResolvers<void>()
	const ready = Promise.withResolvers<void>()
	mocked.load.mockImplementationOnce(() => {
		loading.resolve()
		return ready.promise
	})
	const current = await fixture()
	const result = current.execute()
	await loading.promise
	current.host.epoch = 'second'
	ready.resolve()
	await expect(result).rejects.toMatchObject({ code: 'host_changed' })
	expect(mocked.script).not.toHaveBeenCalled()
})

it('rejects a cached module whose original source differs from the checked input', async () => {
	const current = await fixture()
	for (const path of mocked.inputs.keys())
		mocked.inputs.set(path, 'export default () => "old cached version"')
	await expect(current.execute()).rejects.toMatchObject({ code: 'source_changed' })
	expect(mocked.script).not.toHaveBeenCalled()
})

it('rejects a selected noncallable export before loading or executing its project module', async () => {
	const current = await fixture('export default 42')
	await expect(current.execute()).rejects.toMatchObject({
		code: 'typecheck_failed',
		message: expect.stringContaining('must be a function'),
	})
	expect(mocked.load).not.toHaveBeenCalled()
	expect(mocked.script).not.toHaveBeenCalled()
})

it('waits for the Host to prepare materials before reading the committed catalog', async () => {
	const gate = Promise.withResolvers<void>()
	let ready = false
	await fixture('export default () => null', {
		ensureControlsReady: async () => {
			await gate.promise
			ready = true
		},
	})
	let resolved = false
	const pending = mocked.materials!().then((snapshot) => {
		resolved = true
		return snapshot
	})
	await Promise.resolve()
	await Promise.resolve()
	expect(resolved).toBe(false)
	expect(ready).toBe(false)
	gate.resolve()
	const snapshot = await pending
	expect(ready).toBe(true)
	expect(resolved).toBe(true)
	expect(snapshot).toMatchObject({ definitions: [], services: [], materials: [] })
})
