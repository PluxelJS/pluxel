import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { pluginDefinitionIndexKey, type PluginConstructor, type RootContext } from '@pluxel/core'
import {
	readLoadedPluginModule,
	setServiceControlMaterial,
	type PluginControlMetadata,
	type ServiceControlMaterial,
} from '@pluxel/host/internal'
import {
	generatePluginControl,
	type PluginControlGeneration,
	type PluginControlSource,
	type ServiceControlSource,
} from '@pluxel/rolldown/control'
import type { HostVitePipeline } from '@pluxel/rolldown/internal/vite'
import { normalizePath, type ViteDevServer } from 'vite'
import { getInstalledServiceDefinitions, readServiceDefinition } from '@pluxel/core/internal'
import { collectHostEvaluatedInputs } from './environment'

export type HostPluginControls = Readonly<{
	metadata: ReadonlyMap<string, PluginControlMetadata>
	dependencies: ReadonlySet<string>
	owners: ReadonlyMap<string, ReadonlySet<string>>
	/** Pending and failed analyses retain watch paths, but cannot bound invalidation. */
	declarationRoots?: ReadonlySet<string>
	implementations: ReadonlyMap<string, WeakRef<PluginConstructor>>
	serviceMaterial?: ServiceControlMaterial
}>

export type CapturedHostPluginControlInputs = Readonly<{
	root: string
	cacheDir: string
	sources: readonly PluginControlSource[]
	services: readonly ServiceControlSource[]
	sourceContents: ReadonlyMap<string, string>
	evaluated?: ReadonlyMap<string, string>
	captureError?: unknown
	builtMetadata: ReadonlyMap<string, PluginControlMetadata>
	implementations: ReadonlyMap<string, WeakRef<PluginConstructor>>
	needsSourceAnalysis: boolean
	immediateControls: HostPluginControls
}>

export const emptyHostPluginControls = (): HostPluginControls => ({
	metadata: new Map(),
	dependencies: new Set(),
	owners: new Map(),
	implementations: new Map(),
})

/**
 * Synchronously snapshot all evaluated runner/semantic inputs for a candidate so background
 * control generation cannot be poisoned by later Vite invalidations or rejected candidates.
 */
export function captureHostPluginControlInputs(options: {
	server: ViteDevServer
	entry: string
	plugins: readonly PluginConstructor[]
	semantics: HostVitePipeline['semantics']
	analyzeSources?: boolean
}): CapturedHostPluginControlInputs {
	const selected = new Set(
		options.plugins.map((plugin) => pluginDefinitionIndexKey(plugin.address())),
	)
	const sources = Object.freeze(
		options.semantics
			.sourceDefinitions()
			.filter(
				(source) =>
					source.kind === 'plugin' && selected.has(pluginDefinitionIndexKey(source.definition)),
			),
	)
	const services = Object.freeze([...options.semantics.serviceDefinitions()])
	const allSources = [...sources, ...services]
	const builtMetadata = new Map<string, PluginControlMetadata>()
	// Completed controls can outlive many on-demand revisions. The catalog owns classes.
	const implementations = new Map(
		options.plugins.map((plugin) => [
			pluginDefinitionIndexKey(plugin.address()),
			new WeakRef(plugin),
		]),
	)
	for (const plugin of options.plugins) {
		const loaded = readLoadedPluginModule(plugin)
		if (loaded) builtMetadata.set(pluginDefinitionIndexKey(plugin.address()), loaded.control)
	}
	const needsSourceAnalysis = options.analyzeSources !== false && allSources.length > 0
	const immediateControls: HostPluginControls = {
		metadata: builtMetadata,
		dependencies: new Set(),
		owners: new Map(),
		implementations,
	}
	if (!needsSourceAnalysis) {
		return Object.freeze({
			root: options.server.config.root,
			cacheDir: resolve(options.server.config.cacheDir, 'pluxel-control'),
			sources,
			services,
			sourceContents: new Map(),
			builtMetadata,
			implementations,
			needsSourceAnalysis,
			immediateControls,
		})
	}
	const sourceContents = new Map(options.semantics.sourceContents())
	let evaluated: Map<string, string> | undefined
	let captureError: unknown
	try {
		// Directory/file sources are independent ModuleRunner roots. Their constructors need
		// the same evidence as Plugins imported directly by the application factory.
		evaluated = new Map<string, string>()
		for (const root of new Set([options.entry, ...allSources.map((source) => source.moduleId)])) {
			for (const [path, content] of collectHostEvaluatedInputs(options.server, root)) {
				if (evaluated.has(path) && evaluated.get(path) !== content)
					throw new Error(`source_changed: evaluated roots contain different inputs for ${path}`)
				evaluated.set(path, content)
			}
		}
	} catch (error) {
		evaluated = undefined
		captureError = error
	}
	return Object.freeze({
		root: options.server.config.root,
		cacheDir: resolve(options.server.config.cacheDir, 'pluxel-control'),
		sources,
		services,
		sourceContents,
		...(evaluated ? { evaluated } : {}),
		...(captureError !== undefined ? { captureError } : {}),
		builtMetadata,
		implementations,
		needsSourceAnalysis,
		immediateControls,
	})
}

export type PrepareHostPluginControlsOptions =
	| Readonly<{
			captured: CapturedHostPluginControlInputs
			previous: HostPluginControls
			signal?: AbortSignal
			/**
			 * Run TS7 control analysis off the Vite main event loop inside a `worker_threads` Worker
			 * so synchronous TS7 SyncRpcChannel work never blocks HTTP, HMR, or dev-console probes.
			 */
			offload?: boolean
	  }>
	| Readonly<{
			server: ViteDevServer
			entry: string
			plugins: readonly PluginConstructor[]
			semantics: HostVitePipeline['semantics']
			previous: HostPluginControls
			analyzeSources?: boolean
			signal?: AbortSignal
			offload?: boolean
	  }>

export const CONTROL_WORKER_BOOTSTRAP = `
const { parentPort, workerData } = require('node:worker_threads');
const abort = new AbortController();
parentPort.on('message', () => abort.abort());
// TS7 unreferences its native process and close() signals it without waiting.
// Keep this one-shot Worker alive until Node reaps the compiler, including on abort.
const children = [];
require('node:diagnostics_channel').subscribe('child_process', ({ process: child }) => {
	children.push(new Promise(resolve => child.once('close', resolve)));
});
(async () => {
	let reply;
	try {
		const { generatePluginControl } = await import(workerData.controlModuleUrl);
		abort.signal.throwIfAborted();
		const result = await generatePluginControl({ ...workerData.input, signal: abort.signal });
		reply = { ok: true, result };
	} catch (error) {
		reply = {
			ok: false,
			error: error instanceof Error
				? { name: error.name, message: error.message, stack: error.stack }
				: { message: String(error) },
		};
	}
	await Promise.all(children);
	parentPort.postMessage(reply);
	parentPort.close();
})();
`

type ControlWorkerInput = Readonly<{
	root: string
	definitions: readonly PluginControlSource[]
	services: readonly ServiceControlSource[]
	sources: ReadonlyMap<string, string>
	cacheDir: string
}>

type ControlWorkerMessage =
	| { readonly ok: true; readonly result: PluginControlGeneration }
	| {
			readonly ok: false
			readonly error: Readonly<{ name?: string; message: string; stack?: string }>
	  }

let cachedControlModuleUrl: string | null | undefined

function resolveControlModuleUrl(): string | null {
	if (cachedControlModuleUrl !== undefined) return cachedControlModuleUrl
	try {
		const resolved = createRequire(import.meta.url).resolve('@pluxel/rolldown/control')
		cachedControlModuleUrl = /\.(?:mjs|cjs|js)$/.test(resolved)
			? pathToFileURL(resolved).href
			: null
	} catch {
		cachedControlModuleUrl = null
	}
	return cachedControlModuleUrl
}

function generatePluginControlOffThread(
	input: ControlWorkerInput,
	signal?: AbortSignal,
): Promise<PluginControlGeneration> {
	const controlModuleUrl = resolveControlModuleUrl()
	if (!controlModuleUrl) return generatePluginControl({ ...input, signal })
	signal?.throwIfAborted()
	return new Promise<PluginControlGeneration>((resolvePromise, rejectPromise) => {
		let settled = false
		const worker = new Worker(CONTROL_WORKER_BOOTSTRAP, {
			eval: true,
			workerData: { controlModuleUrl, input },
		})
		const cleanup = (): void => {
			signal?.removeEventListener('abort', onAbort)
		}
		const finish = (outcome: () => void): void => {
			if (settled) return
			settled = true
			cleanup()
			void worker.terminate()
			outcome()
		}
		const onAbort = (): void => {
			worker.postMessage('abort', [])
		}
		signal?.addEventListener('abort', onAbort, { once: true })
		worker.once('message', (message: ControlWorkerMessage) => {
			if (signal?.aborted) {
				finish(() => rejectPromise(signal.reason))
				return
			}
			if (message.ok === true) {
				finish(() => resolvePromise(message.result))
				return
			}
			const { error: failure } = message
			const error = new Error(failure.message)
			if (failure.name) error.name = failure.name
			if (failure.stack) error.stack = failure.stack
			finish(() => rejectPromise(error))
		})
		worker.once('error', (error) => {
			finish(() => rejectPromise(error))
		})
		worker.once('exit', (code) => {
			if (settled) return
			finish(() =>
				rejectPromise(new Error(`Control generation worker exited unexpectedly with code ${code}`)),
			)
		})
	})
}

/** Prepare one control attachment alongside the exact evaluated catalog candidate. */
export async function prepareHostPluginControls(
	options: PrepareHostPluginControlsOptions,
): Promise<HostPluginControls> {
	options.signal?.throwIfAborted()
	const captured =
		'captured' in options
			? options.captured
			: captureHostPluginControlInputs({
					server: options.server,
					entry: options.entry,
					plugins: options.plugins,
					semantics: options.semantics,
					analyzeSources: options.analyzeSources,
				})
	const { sources, services, implementations } = captured
	const metadata = new Map(captured.builtMetadata)
	if (!captured.needsSourceAnalysis) {
		return { metadata, dependencies: new Set(), owners: new Map(), implementations }
	}
	const allSources = [...sources, ...services]
	try {
		if (captured.captureError !== undefined) throw captured.captureError
		const evaluated = captured.evaluated!
		for (const source of allSources) {
			options.signal?.throwIfAborted()
			const actual = evaluated.get(normalizePath(source.moduleId))
			const disk = await readFile(source.moduleId, 'utf8').catch((): undefined => undefined)
			if (actual === undefined || disk === undefined || actual !== disk)
				throw new Error(
					`source_changed: evaluated Plugin input cannot be matched: ${source.moduleId}`,
				)
		}
		options.signal?.throwIfAborted()
		const generationInput = {
			root: captured.root,
			definitions: sources,
			services,
			sources: captured.sourceContents,
			cacheDir: captured.cacheDir,
		}
		const generation = options.offload
			? await generatePluginControlOffThread(generationInput, options.signal)
			: await generatePluginControl({
					...generationInput,
					signal: options.signal,
				})
		options.signal?.throwIfAborted()
		const hash = (content: string) => createHash('sha256').update(content).digest('hex')
		for (const source of allSources) {
			const actual = evaluated.get(normalizePath(source.moduleId))
			if (actual === undefined || hash(actual) !== generation.inputs[source.moduleId])
				throw new Error(
					`source_changed: evaluated Plugin input cannot be matched: ${source.moduleId}`,
				)
		}
		for (const [path, source] of evaluated) {
			const checked = generation.inputs[path]
			if (checked !== undefined && hash(source) !== checked)
				throw new Error(
					`source_changed: cached runtime dependency differs from the declaration program: ${path}`,
				)
		}
		const material = Object.freeze({
			snapshot: generation.snapshot,
			manifest: generation.manifest,
			files: generation.files,
		})
		for (const item of generation.manifest.definitions) {
			const key = pluginDefinitionIndexKey(item.definition)
			const previous = options.previous.metadata.get(key)
			const implementation = implementations.get(key)?.deref()
			if (
				previous?.state === 'available' &&
				implementation &&
				options.previous.implementations.get(key)?.deref() === implementation &&
				(previous.contracts.config !== item.contracts.config ||
					previous.contracts.instance !== item.contracts.instance)
			)
				throw new Error(
					`source_changed: declaration changed without definition replacement: ${key}`,
				)
			metadata.set(
				key,
				Object.freeze({ state: 'available', format: 2, contracts: item.contracts, material }),
			)
		}
		const owners = new Map<string, Set<string>>()
		const declarationRoots = new Set<string>()
		for (const source of allSources) {
			const owner = normalizePath(source.moduleId)
			declarationRoots.add(owner)
			for (const input of generation.definitionInputs[
				pluginDefinitionIndexKey(source.definition)
			] ?? []) {
				const file = normalizePath(input)
				if (file.includes('/node_modules/')) continue
				let affected = owners.get(file)
				if (!affected) owners.set(file, (affected = new Set()))
				affected.add(owner)
			}
		}
		const dependencies = new Set(owners.keys())
		return {
			metadata,
			dependencies,
			owners,
			declarationRoots,
			implementations,
			...(services.length > 0 ? { serviceMaterial: material } : {}),
		}
	} catch (error) {
		if (options.signal?.aborted) throw options.signal.reason
		const message = error instanceof Error ? error.message : String(error)
		for (const source of sources)
			metadata.set(
				pluginDefinitionIndexKey(source.definition),
				Object.freeze({
					state: 'unavailable',
					reason: message.includes('source_changed') ? 'source_changed' : 'analysis_failed',
					message,
				}),
			)
		return {
			metadata,
			dependencies: options.previous.dependencies,
			owners: options.previous.owners,
			implementations,
		}
	}
}

/** The evaluated Host's fixed plan selects which source declarations receive materials. */
export function installHostServiceControls(ctx: RootContext, controls: HostPluginControls): void {
	const material = controls.serviceMaterial
	if (!material) return
	for (const target of getInstalledServiceDefinitions(ctx)) {
		const metadata = readServiceDefinition(target)
		if (!metadata.definition) continue
		const key = pluginDefinitionIndexKey(metadata.definition)
		const entry = material.manifest.services.find(
			(candidate) => pluginDefinitionIndexKey(candidate.definition) === key,
		)
		if (!entry) continue
		if (metadata.contract && metadata.contract !== entry.contract)
			throw new Error(
				`source_changed: service declaration changed without implementation replacement: ${key}`,
			)
		setServiceControlMaterial(target, material)
	}
}
