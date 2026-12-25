import {
	pluginDefinitionAddressEqual,
	pluginDefinitionIndexKey,
	type PluginConstructor,
} from '@pluxel/core'
import { hostViteProfile, type HostViteProfile } from './profile'
import { installHostViteShutdown } from './internal/host-session'
import { createHostDependencyWatch } from './dependency-watch'
import { createHostModuleBytes } from './module-bytes'
import { checkDevelopmentWorkspace } from './workspace-setup'
import { requirePluginService } from '@pluxel/core/internal'
import { randomUUID } from 'node:crypto'
import type { ProjectScriptsAttachment } from './console/attachment'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveHostEnv } from '@pluxel/host/environment'
import {
	type HostApplicationFactory,
	type PluginHost,
	type PluginApplyReport,
	type RuntimeUpdateSnapshot,
} from '@pluxel/host'
import {
	createResolvedHost,
	hasControlConsumerService,
	hasBoundConfig,
	installHostControlPreparation,
	loadNativeHostServiceControls,
	installPluginSources,
	prepareHostApplication,
	resolveHostApplication,
	setHostCatalogProvenance,
	installedPackageFacts,
	recordLoadedPluginModule,
	readLoadedPluginModule,
	resolveNativeImport,
	readLoadedHostApplicationModule,
	readViteAssembly,
	type PluginCatalogProvenance,
	type ResolvedHostApplication,
	installHostRecentUpdates,
	PluginRecentUpdateTracker,
} from '@pluxel/host/internal'
import {
	type PluginExecutionSnapshot,
	type PluginUpdateBatchSnapshot,
	type RuntimeUpdateError,
} from '@pluxel/host/internal/protocol'
import {
	portableUpdatePath,
	describeUpdateError,
	createViteDiagnostics,
	createHostDiagnostics,
} from './internal/update-error'
import { createHostVitePipeline } from '@pluxel/rolldown/internal/vite'
import { normalizePath, type Plugin, type PluginOption, type ViteDevServer } from 'vite'
import {
	createHostViteDriver,
	HostViteClosedError,
	HostVitePendingError,
	type HostViteBatch,
	type HostViteChange,
} from './driver'
import { beginHostCandidate } from './candidate'
import { createHostSourceEvaluator, type HostSourceCandidate } from './application-sources'
import { ViteApplicationRecovery } from './internal/vite-application-recovery'
import { invalidateHostChangedModules } from './invalidation'
import {
	isHostNativeModule,
	collectHostImportFiles,
	importHostModule,
	hostEnvironment,
	HOST_VITE_ENVIRONMENT,
} from './environment'
import { hostViteSingletons } from './singletons'
import { attachHostVitePlugins, type HostViteCandidate, type HostViteCatalog } from './attachments'
import {
	captureHostPluginControlInputs,
	emptyHostPluginControls,
	prepareHostPluginControls,
	installHostServiceControls,
	type CapturedHostPluginControlInputs,
	type HostPluginControls,
} from './control'

export type HostViteOptions = Readonly<{
	/** Application module default-exporting defineHostApplication(factory) or defineApplication(factory). Relative to Vite root. */
	entry: string
	/** Enable the local TypeScript console. @defaultValue false */
	scripts?: boolean
	/** When to prepare source controls in development: on-demand or eagerly before startup and updates. Production always prepares controls eagerly. @defaultValue 'on-demand' */
	controls?: 'on-demand' | 'eager'
	/** Shallow immutable startup bindings shared by the application factory and prepare; omitted means an empty record. */
	bindings?: Readonly<Record<string, unknown>>
	/** Observe each settled Vite update, including initial evaluation and Host replacement. */
	onUpdateSettled?: (
		update: Extract<RuntimeUpdateSnapshot, { state: 'settled' }>,
	) => void | Promise<void>
}>

class HostInitializationError extends Error {
	override readonly name = 'HostInitializationError'
	readonly code = 'host_initialization_failed'
	constructor(cause: unknown) {
		super('[host-vite] Host initialization failed', { cause })
	}
}

/** Host Vite assembly owning one runner, source evaluator and candidate protocol. */
export function hostVite(options: HostViteOptions): PluginOption[] {
	if (
		!options ||
		typeof options !== 'object' ||
		(Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null)
	)
		throw new TypeError('[host-vite] options must be a plain object')
	for (const key of Object.keys(options))
		if (!['entry', 'scripts', 'controls', 'bindings', 'onUpdateSettled'].includes(key))
			throw new TypeError(`[host-vite] unsupported ${key}`)
	const {
		entry: inputEntry,
		scripts: enableScripts,
		controls: controlMode,
		bindings: inputBindings,
		onUpdateSettled,
	} = options
	if (typeof inputEntry !== 'string' || !inputEntry.trim())
		throw new TypeError('[host-vite] entry is required')
	if (enableScripts !== undefined && typeof enableScripts !== 'boolean')
		throw new TypeError('[host-vite] scripts must be a boolean')
	if (controlMode !== undefined && controlMode !== 'on-demand' && controlMode !== 'eager')
		throw new TypeError("[host-vite] controls must be 'on-demand' or 'eager'")
	const eagerControlOption = controlMode === 'eager'
	if (onUpdateSettled !== undefined && typeof onUpdateSettled !== 'function')
		throw new TypeError('[host-vite] onUpdateSettled must be a function')
	if (
		inputBindings !== undefined &&
		(!inputBindings ||
			typeof inputBindings !== 'object' ||
			(Object.getPrototypeOf(inputBindings) !== Object.prototype &&
				Object.getPrototypeOf(inputBindings) !== null))
	)
		throw new TypeError('[host-vite] bindings must be a plain record')
	const bindings = Object.freeze({ ...inputBindings })
	const moduleBytes = createHostModuleBytes()
	let profile: HostViteProfile = 'development'
	let translationsWatch: ReturnType<typeof createHostDependencyWatch> | undefined
	const pipeline = createHostVitePipeline({
		environment: HOST_VITE_ENVIRONMENT,
		applicationEntry: () => (profile === 'development' ? entry : undefined),
		watchParaglideInputs: async (files) => translationsWatch?.replace(files),
		matchesDisk: (rawId, code) => moduleBytes.matchesLoaded(rawId, code),
	})
	const driver = createHostViteDriver({
		apply: async (batch) => {
			if (batch.full || batch.changes.some((change) => change.kind === 'source')) await apply(batch)
			else await updateArtifacts(batch)
		},
		onError: (error) => report(error),
	})
	const recentUpdates = new PluginRecentUpdateTracker()
	let server: ViteDevServer
	let entry: string
	let sources: ReturnType<typeof createHostSourceEvaluator>
	let active: PluginHost | undefined
	let application: ResolvedHostApplication | undefined
	let applicationFactory: HostApplicationFactory | undefined
	let fixedApplication: ResolvedHostApplication | undefined
	let provenance = new Map<PluginConstructor, PluginCatalogProvenance>()
	let controls = emptyHostPluginControls()
	let completedControls = emptyHostPluginControls()
	let controlRevision = 0
	let controlAbort: AbortController | undefined
	let controlPending: Promise<void> | undefined
	let deferredControls: (() => void) | undefined
	let pinControls = false
	let files = new Set<string>()
	let acceptedCatalog: HostViteCatalog | undefined
	let acceptedSources:
		| { entries: ReadonlySet<string>; bytes: ReadonlyMap<string, string> }
		| undefined
	let closing = false
	let shutdown: Promise<void> | undefined
	let scripts: ProjectScriptsAttachment | undefined
	let dependencies: ReturnType<typeof createHostDependencyWatch> | undefined
	const epochs = new WeakMap<PluginHost, string>()
	const attachments = new WeakMap<PluginHost, Awaited<ReturnType<typeof attachHostVitePlugins>>>()
	const diagnostics = createHostDiagnostics(
		() => (closing ? undefined : active?.ctx.logger),
		createViteDiagnostics(() => server.config.logger),
	)
	const pendingUpdateObservers = new Set<Promise<void>>()
	const drainUpdateObservers = async (): Promise<void> => {
		while (pendingUpdateObservers.size > 0) {
			await Promise.all(pendingUpdateObservers)
		}
	}
	const stopObservingUpdates = onUpdateSettled
		? recentUpdates.subscribeUpdates((update) => {
				if (update?.state !== 'settled') return
				const task = Promise.resolve()
					.then(() => onUpdateSettled(update))
					.catch((error) => diagnostics.error('Vite Host update observer failed', { error }))
					.finally(() => {
						pendingUpdateObservers.delete(task)
					})
				pendingUpdateObservers.add(task)
			})
		: undefined
	const recovery = new ViteApplicationRecovery(diagnostics)
	const report = (error: unknown): void => {
		diagnostics.error('Vite Host update failed', { error })
	}
	const syncWatchedDependencies = async (): Promise<void> => {
		await dependencies?.replace(
			[...new Set([...files, ...controls.dependencies])].filter(
				(file) =>
					!sources.covers(file) &&
					!pipeline.paraglide.isGenerated(file) &&
					!pipeline.paraglide.tracks(file),
			),
		)
	}
	const cancelPendingControls = (): Promise<void> | undefined => {
		deferredControls = undefined
		const abort = controlAbort
		const pending = controlPending
		controlAbort = undefined
		controlPending = undefined
		abort?.abort()
		return pending
	}
	const waitForControls = async (signal?: AbortSignal): Promise<void> => {
		for (;;) {
			signal?.throwIfAborted()
			const pending = controlPending
			if (!pending) return
			await raceAbort(pending, signal)
			signal?.throwIfAborted()
			if (controlPending === pending) return
		}
	}
	const requestControls = async (host: PluginHost, signal?: AbortSignal): Promise<void> => {
		signal?.throwIfAborted()
		if (closing || host !== active) throw new HostViteClosedError()
		const revision = controlRevision
		if (deferredControls) {
			// A first request cannot build the accepted snapshot from unapplied disk inputs.
			driver.assertApplied()
			deferredControls()
		}
		// A subsequent pause must keep serving this snapshot across rejected/unapplied edits.
		pinControls = true
		await waitForControls(signal)
		if (closing || host !== active) throw new HostViteClosedError()
		if (revision !== controlRevision) throw new HostVitePendingError()
	}
	const stageControls = (
		captured: CapturedHostPluginControlInputs,
		committedPlugins: readonly PluginConstructor[],
		baseProvenance: ReadonlyMap<PluginConstructor, PluginCatalogProvenance>,
	): void => {
		cancelPendingControls()
		const revision = ++controlRevision
		if (driver.status().mode === 'auto') pinControls = false
		if (!captured.needsSourceAnalysis) {
			controls = captured.immediateControls
			completedControls = captured.immediateControls
			return
		}
		// Keep previously discovered type-only dependency watches active until this revision finishes.
		controls = {
			...captured.immediateControls,
			dependencies: controls.dependencies,
			owners: controls.owners,
		}
		deferredControls = () => {
			deferredControls = undefined
			const previous = completedControls
			const abort = new AbortController()
			controlAbort = abort
			const task = (async () => {
				try {
					const prepared = await prepareHostPluginControls({
						captured,
						previous,
						signal: abort.signal,
						offload: true,
					})
					if (closing || abort.signal.aborted || controlRevision !== revision) return
					await driver.enqueue(async () => {
						if (closing || abort.signal.aborted || controlRevision !== revision || !active) return
						const updatedProvenance = withControlsProvenance(baseProvenance, prepared)
						installHostServiceControls(active.ctx, prepared)
						setHostCatalogProvenance(active.ctx, updatedProvenance)
						await active.updateCatalog(committedPlugins)
						provenance = updatedProvenance
						controls = prepared
						completedControls = prepared
						await syncWatchedDependencies()
					})
				} catch (error) {
					if (closing || abort.signal.aborted || error instanceof HostViteClosedError) return
					diagnostics.error('Vite Host control preparation failed', { error })
				} finally {
					if (controlAbort === abort) controlAbort = undefined
					if (controlPending === task) controlPending = undefined
				}
			})()
			controlPending = task
		}
		// Only a material consumer pins manual batches. Automatic saves never prefetch.
		if (pinControls) deferredControls()
	}
	const create = async (
		declaration: ResolvedHostApplication,
		facts: ReadonlyMap<PluginConstructor, PluginCatalogProvenance>,
		catalog: HostViteCatalog,
		candidateControls: HostPluginControls,
	): Promise<PluginHost> => {
		const instance = await createResolvedHost(declaration, entry)
		try {
			if (profile === 'development' && !eagerControlOption)
				installHostControlPreparation(instance.ctx, (signal) => requestControls(instance, signal))
			installHostServiceControls(instance.ctx, candidateControls)
			await loadNativeHostServiceControls(instance.ctx, server.config.root)
			setHostCatalogProvenance(instance.ctx, facts)
			installHostRecentUpdates(instance.ctx, recentUpdates)
			installPluginSources(instance.ctx, {
				root: server.config.root,
				sources: declaration.sources ?? [],
				updates: 'live',
			})
			attachments.set(
				instance,
				await attachHostVitePlugins(
					instance,
					server,
					pipeline.semantics,
					catalog,
					profile,
					declaration.startup,
				),
			)
			await prepareHostApplication(declaration, instance)
			epochs.set(instance, randomUUID())
			return instance
		} catch (error) {
			throw await closeFailedHost(instance, error)
		}
	}
	const apply = async (batch?: HostViteBatch): Promise<void> => {
		if (closing) return
		let translations: string[] = []
		if (batch) {
			const sourceSnapshot = acceptedSources
			let validatedSources = false
			if (
				!batch.full &&
				sourceSnapshot &&
				batch.changes.some(
					(change) =>
						change.kind === 'source' &&
						change.type === 'update' &&
						sourceSnapshot.entries.has(change.file),
				)
			) {
				try {
					const entries = await sources.entries()
					validatedSources =
						acceptedSources === sourceSnapshot &&
						entries.length === sourceSnapshot.entries.size &&
						entries.every((file) => sourceSnapshot.entries.has(file))
				} catch (error) {
					sourceFailed(error)
					throw error
				}
			}
			const changes: HostViteChange[] = []
			for (const change of batch.changes) {
				if (change.kind !== 'source') continue
				if (change.type === 'update' && !recovery.matches(change.file)) {
					// A separate transform request can load new bytes before this batch.
					// Only an accepted application snapshot can acknowledge an edit.
					if (
						sourceSnapshot &&
						dependencies?.covers(change.file) &&
						(await moduleBytes.unchanged(change.file, sourceSnapshot.bytes))
					)
						continue
					if (validatedSources && sourceSnapshot?.entries.has(change.file)) {
						const changed = await moduleBytes.changed(
							collectHostImportFiles(server, change.file),
							sourceSnapshot.bytes,
						)
						if (changed.length === 0) continue
					}
				}
				changes.push(change)
			}
			if (!batch.full && changes.length === 0) {
				const attachment = active ? attachments.get(active) : undefined
				if (batch.changes.some(({ kind, file }) => kind === 'artifact' || attachment?.tracks(file)))
					await updateArtifacts(batch)
				return
			}
			const sourceChanges = changes.filter(
				({ file }) =>
					!pipeline.paraglide.tracks(file) || files.has(file) || controls.owners.has(file),
			)
			translations = changes
				.filter(({ file }) => pipeline.paraglide.tracks(file))
				.map(({ file }) => file)
			const dependenciesToCheck = new Set<string>()
			for (const change of sourceChanges) {
				if (sources.covers(change.file)) {
					for (const file of collectHostImportFiles(server, change.file))
						dependenciesToCheck.add(file)
				}
			}
			if (sourceChanges.length > 0 || batch.full) {
				invalidateHostChangedModules({
					server,
					changes: sourceChanges.map(({ file, type }) => ({
						file,
						type,
						allowMissing: sources.covers(file),
					})),
					controls,
					applicationFiles: recovery.invalidationFiles(files),
					changedDependencies: await moduleBytes.changed(
						dependenciesToCheck,
						sourceSnapshot?.bytes,
						{ onlyLoaded: true },
					),
					recovering: sourceChanges.some(({ file }) => recovery.matches(file)),
					recoverMissingImports:
						// An unavailable Host can retain evaluated modules from an attempt whose
						// compiler facts rolled back. Retry those modules with the repaired one.
						!active ||
						batch.full ||
						sourceChanges.some(
							(change) =>
								recovery.requiresResolutionRetry(change.file) ||
								(change.type === 'create' && !sources.covers(change.file)),
						),
				})
			}
		}
		const candidate = beginHostCandidate({ entry, semantics: pipeline.semantics, recovery })
		let sourceCandidate: HostSourceCandidate<ResolvedHostApplication> | undefined
		let nextSourceBytes: ReadonlyMap<string, string> | undefined
		let nextBaseProvenance: Map<PluginConstructor, PluginCatalogProvenance> | undefined
		let nextProvenance = provenance
		let nextControls = controls
		let capturedControls: CapturedHostPluginControlInputs | undefined
		let nextCatalog: HostViteCatalog | undefined
		let accepted = false
		let restored = false
		let replacement = false
		let compensation: ResolvedHostApplication | undefined
		let nextFactory: HostApplicationFactory | undefined
		let nextFixed: ResolvedHostApplication | undefined
		let lifecycle: PluginApplyReport | undefined
		let updateError: RuntimeUpdateError | null = null
		const started = performance.now()
		const previousCatalog = active?.catalog()
		const previousFiles = files
		recentUpdates.beginUpdate(
			batch?.changes.length === 1
				? portableUpdatePath(batch.changes[0]!.file, server.config.root)
				: null,
		)
		let artifactCandidate: HostViteCandidate | undefined
		let artifactSettlement: Promise<void> | undefined
		const settleModules = async (accept: boolean): Promise<void> => {
			let observed: ReadonlySet<string> = previousFiles
			if (accept) await candidate.accept()
			else {
				const rejected = await candidate.reject()
				if (!rejected) return
				observed = rejected.modules
			}
			// Once a dependency leaves the application, edits to it need not reach our
			// watchers. A future import must acquire its transform and namespace again.
			const changes = []
			for (const file of observed) {
				if (files.has(file)) continue
				moduleBytes.forget(server, file)
				// Lazily externalized native/third-party modules leave Vite's graph once first
				// fetched, without leaving the application; invalidating them would evict importers.
				if (isHostNativeModule(server, file)) continue
				changes.push({ file, allowMissing: true })
			}
			if (changes.length > 0)
				invalidateHostChangedModules({
					server,
					changes,
					applicationFiles: files,
					recoverMissingImports: false,
				})
		}
		const settle = async (accept: boolean): Promise<void> => {
			if (accept && sourceCandidate && nextSourceBytes)
				acceptedSources = { entries: sourceCandidate.sourceFiles, bytes: nextSourceBytes }
			const results = await Promise.allSettled([
				Promise.resolve().then(() =>
					accept ? artifactCandidate?.commit() : artifactCandidate?.rollback(),
				),
				accept ? sourceCandidate?.accept() : sourceCandidate?.reject(),
				settleModules(accept),
			])
			const errors = results.flatMap((result) =>
				result.status === 'rejected' ? [result.reason] : [],
			)
			if (errors.length > 0)
				throw new AggregateError(errors, '[host-vite] candidate settlement failed')
		}
		try {
			await candidate.run(async () => {
				if (batch?.full || translations.length > 0) {
					const affected = await pipeline.paraglide.prepare(batch?.full ? undefined : translations)
					if (affected.length > 0 || !active) {
						invalidateHostChangedModules({
							server,
							changes: affected.map((file) => ({ file, allowMissing: true })),
							applicationFiles: recovery.invalidationFiles(files),
							recoverMissingImports: !active,
						})
					}
				}
				const namespace = await importHostModule<Record<string, unknown>>(server, entry)
				if (typeof namespace.default !== 'function')
					throw new TypeError(
						'[host-vite] Application must default-export defineHostApplication(factory) or defineApplication(factory)',
					)
				nextFactory = namespace.default as HostApplicationFactory
				const assembly = readViteAssembly(nextFactory)
				const reused =
					active && fixedApplication && applicationFactory
						? reuseApplication(fixedApplication, applicationFactory, nextFactory)
						: undefined
				const declared =
					reused ??
					(await resolveHostApplication(nextFactory, {
						root: server.config.root,
						mode: profile,
						env: { ...process.env, NODE_ENV: profile },
						bindings,
					}))
				nextFixed = declared
				sourceCandidate = await sources.evaluate({
					application: declared,
					entryFiles: collectHostImportFiles(server, entry),
				})
				nextSourceBytes = moduleBytes.snapshot(server, sourceCandidate.files)
				if (closing) throw new HostViteClosedError()
				const next = sourceCandidate.application
				nextCatalog = Object.freeze({
					applicationModule: readLoadedHostApplicationModule(nextFactory),
					modules: sourceCandidate.files,
					plugins: Object.freeze([...next.plugins]),
					definitions: Object.freeze(next.plugins.map((plugin) => plugin.definitionAddress())),
				})
				for (const [module, definitions] of pipeline.semantics.builtDefinitionModules(
					sourceCandidate.files,
				)) {
					const owner = installedPackageFacts(module)
					if (!owner) continue
					for (const plugin of next.plugins)
						if (definitions.has(pluginDefinitionIndexKey(plugin.definitionAddress())))
							recordLoadedPluginModule(plugin, module, owner)
				}
				const fixed = new Set(declared.plugins)
				for (const plugin of declared.plugins) {
					if (
						pipeline.semantics.classifyDefinitionArtifact(
							plugin.definitionAddress(),
							sourceCandidate.files,
						) !== 'unreported' ||
						readLoadedPluginModule(plugin)
					)
						continue
					const definition = plugin.definitionAddress()
					if (definition.entry.kind === 'source-entry') continue
					const specifier =
						definition.entry.packageName +
						(definition.entry.kind === 'package-subpath' ? definition.entry.subpath.slice(1) : '')
					const file = resolveNativeImport(server.config.root, specifier)
					const publicExports = isHostNativeModule(server, file)
						? await import(pathToFileURL(file).href)
						: undefined
					if (publicExports?.[definition.exportName] === plugin) {
						const owner = installedPackageFacts(file)
						if (owner) recordLoadedPluginModule(plugin, file, owner)
					}
				}

				capturedControls = captureHostPluginControlInputs({
					server,
					entry,
					plugins: next.plugins,
					semantics: pipeline.semantics,
					analyzeSources:
						eagerControlOption ||
						enableScripts === true ||
						hasControlConsumerService(next.services),
				})
				const eagerControls = profile === 'production' || eagerControlOption
				nextControls =
					eagerControls && capturedControls.needsSourceAnalysis
						? await prepareHostPluginControls({
								captured: capturedControls,
								previous: completedControls,
							})
						: capturedControls.immediateControls
				nextBaseProvenance = new Map(
					next.plugins.map((plugin) => {
						const definition = plugin.definitionAddress()
						let artifactKind = pipeline.semantics.classifyDefinitionArtifact(
							definition,
							sourceCandidate!.files,
						)
						if (artifactKind === 'unreported' && readLoadedPluginModule(plugin))
							artifactKind = 'built-module'
						if (artifactKind === 'unreported')
							throw new TypeError(
								`[host-vite] Plugin ${pluginDefinitionIndexKey(definition)} evaluated by application ${entry} lacks an authoritative source or built artifact fact; load Plugin source through semantic lowering or supply a compiled module with the current literal ABI`,
							)
						const execution: PluginExecutionSnapshot = fixed.has(plugin)
							? {
									kind: 'vite',
									origin: 'fixed',
									artifact: { kind: artifactKind },
									update: {
										kind:
											assembly && !hasBoundConfig(declared.config, plugin)
												? 'definition-hmr'
												: 'host-reload',
									},
								}
							: {
									kind: 'vite',
									origin: 'source',
									artifact: { kind: artifactKind },
									update: { kind: 'definition-hmr' },
								}
						return [
							plugin,
							{
								execution,
								sourceFiles: sourceCandidate!.sourceFilesByPlugin.get(plugin),
							},
						]
					}),
				)
				nextProvenance = withControlsProvenance(nextBaseProvenance, nextControls)
				const replace = !reused || sourceCandidate.declarationsChanged
				if (replace) {
					replacement = true
					recentUpdates.updatePhase('application-reload')
					const previous = application
					await scripts?.hostChanged()
					const previousHost = active
					active = undefined
					compensation = previous
					let nextHost: PluginHost | undefined
					try {
						await previousHost?.close()
						if (closing) throw new HostViteClosedError()
						nextHost = await create(next, nextProvenance, nextCatalog, nextControls)
						if (closing) throw new HostViteClosedError()
						lifecycle = await nextHost.start()
						if (!closing) attachments.get(nextHost)?.afterStart()
					} catch (error) {
						const failure = await closeFailedHost(nextHost, error)
						throw previousHost ? failure : new HostInitializationError(failure)
					}
					active = nextHost
					accepted = true
				} else {
					try {
						installHostServiceControls(active!.ctx, nextControls)
						setHostCatalogProvenance(active!.ctx, nextProvenance)
						recentUpdates.updatePhase('artifacts')
						artifactCandidate = await attachments.get(active!)?.prepareCandidate(nextCatalog, batch)
						recentUpdates.updatePhase('commit')
						lifecycle = await active!.updateCatalog(next.plugins, {
							onGraphCommitted() {
								artifactCandidate?.commit()
							},
						})
						accepted = true
					} catch (error) {
						// Post-PONR lifecycle/observer failure cannot roll semantic facts back behind the graph.
						accepted = active!.catalog().revision !== previousCatalog?.revision
						throw error
					}
				}
				application = next
				applicationFactory = nextFactory
				fixedApplication = nextFixed
				provenance = nextProvenance
				acceptedCatalog = nextCatalog
				files = sourceCandidate.files
				if (
					profile === 'development' &&
					!eagerControlOption &&
					capturedControls &&
					nextBaseProvenance
				) {
					stageControls(capturedControls, next.plugins, nextBaseProvenance)
				} else {
					cancelPendingControls()
					controlRevision += 1
					controls = nextControls
					completedControls = nextControls
				}
				await settle(true)
				await syncWatchedDependencies()
				artifactSettlement = artifactCandidate?.afterCommit?.()
				await artifactSettlement
			})
		} catch (error) {
			let failure = error
			try {
				if (accepted && sourceCandidate) {
					application = sourceCandidate.application
					applicationFactory = nextFactory
					fixedApplication = nextFixed
					provenance = nextProvenance
					acceptedCatalog = nextCatalog
					files = sourceCandidate.files
					if (
						profile === 'development' &&
						!eagerControlOption &&
						capturedControls &&
						nextBaseProvenance
					) {
						stageControls(capturedControls, sourceCandidate.application.plugins, nextBaseProvenance)
					} else {
						cancelPendingControls()
						controlRevision += 1
						controls = nextControls
						completedControls = nextControls
					}
					await settle(true)
					await syncWatchedDependencies()
				} else {
					if (active) setHostCatalogProvenance(active.ctx, provenance)
					await settle(false)
				}
			} catch (settlementError) {
				failure = new AggregateError(
					[error, settlementError],
					'[host-vite] update settlement failed',
					{ cause: error },
				)
			}
			if (accepted && !artifactSettlement) {
				try {
					await artifactCandidate?.afterCommit?.()
				} catch (settlementError) {
					failure = new AggregateError(
						[failure, settlementError],
						'[host-vite] artifact settlement failed',
						{ cause: failure },
					)
				}
			}
			// Compensation borrows only committed semantic facts, outside the rejected candidate scope.
			if (!accepted && compensation && !closing) {
				let restoredHost: PluginHost | undefined
				try {
					const restoredFixed = await resolveHostApplication(
						applicationFactory!,
						compensation.startup,
					)
					const restoredApplication = { ...restoredFixed, plugins: compensation.plugins }
					restoredHost = await create(restoredApplication, provenance, acceptedCatalog!, controls)
					if (closing) throw new HostViteClosedError()
					lifecycle = await restoredHost.start()
					if (!closing) attachments.get(restoredHost)?.afterStart()
					active = restoredHost
					application = restoredApplication
					fixedApplication = restoredFixed
					restored = true
				} catch (restoreError) {
					const restoreFailure = await closeFailedHost(restoredHost, restoreError)
					failure = new AggregateError(
						[failure, restoreFailure],
						'[host-vite] replacement and compensation failed',
						{ cause: restoreError },
					)
				}
			}
			updateError = describeUpdateError(failure, server.config.root)
			if (!accepted) {
				try {
					const rejected = await candidate.reject()
					updateError = describeUpdateError(failure, server.config.root, rejected?.imports)
				} catch {
					/* Settlement failure is already included above. */
				}
			}
			throw failure
		} finally {
			const commit = lifecycle?.core.status === 'committed' ? lifecycle.core.summary : undefined
			let result: Pick<PluginUpdateBatchSnapshot, 'outcome' | 'phase'>
			if (restored) result = { outcome: 'restored-previous', phase: 'application-reload' }
			else if (accepted) {
				if (updateError) result = { outcome: 'applied-with-issues', phase: 'commit' }
				else if (commit?.lifecycleReport.issues.length)
					result = { outcome: 'applied-with-issues', phase: 'lifecycle' }
				else result = { outcome: 'applied', phase: null }
			} else if (!active) result = { outcome: 'failed', phase: 'application-reload' }
			else {
				const phase = recentUpdates.latestUpdate()?.phase
				result = {
					outcome: 'retained-previous',
					phase: phase === 'evaluate' || phase === 'artifacts' ? phase : 'commit',
				}
			}
			const catalog = active?.catalog()
			// Unknown evaluation failures belong to the attempt, not every old definition.
			const definitionKeys =
				accepted || restored
					? (catalog?.entries ?? [])
							.filter(
								(definition) =>
									replacement ||
									previousCatalog?.byDefinition.get(definition.indexKey)?.candidate
										.implementation !== definition.candidate.implementation,
							)
							.map((definition) => definition.indexKey)
					: []
			recentUpdates.record({
				definitionKeys,
				batch: {
					...result,
					scope: replacement || !active || !sourceCandidate ? 'application' : 'definitions',
					durationMs: performance.now() - started,
				},
				...(commit && active
					? {
							lifecycle: {
								commit,
								addressOf: (slot) => requirePluginService(active!.ctx).nodeAddressOf(slot),
							},
						}
					: {}),
			})
			recentUpdates.finishUpdate(updateError)
		}
	}

	const updateArtifacts = async (batch: HostViteBatch): Promise<void> => {
		if (!active || closing) return
		const candidate = beginHostCandidate({ entry, semantics: pipeline.semantics, recovery })
		let prepared: HostViteCandidate | undefined
		let committed = false
		let artifactSettlement: Promise<void> | undefined
		let updateError: RuntimeUpdateError | null = null
		const started = performance.now()
		recentUpdates.beginUpdate(
			batch.changes.length === 1
				? portableUpdatePath(batch.changes[0]!.file, server.config.root)
				: null,
		)
		recentUpdates.updatePhase('artifacts')
		try {
			await candidate.run(async () => {
				prepared = await attachments.get(active!)?.prepareCandidate(acceptedCatalog!, batch)
			})
			if (closing) throw new HostViteClosedError()
			committed = true
			prepared?.commit()
			recentUpdates.updatePhase('commit')
			await candidate.accept()
			artifactSettlement = prepared?.afterCommit?.()
			await artifactSettlement
		} catch (error) {
			let failure = error
			const results = await Promise.allSettled([
				Promise.resolve().then(() => {
					return !committed ? prepared?.rollback() : undefined
				}),
				committed ? candidate.accept() : candidate.reject(),
				committed && !artifactSettlement
					? Promise.resolve().then(() => prepared?.afterCommit?.())
					: undefined,
			])
			const errors = results.flatMap((result) =>
				result.status === 'rejected' ? [result.reason] : [],
			)
			if (errors.length > 0)
				failure = new AggregateError([error, ...errors], '[host-vite] artifact settlement failed', {
					cause: error,
				})
			updateError = describeUpdateError(failure, server.config.root)
			throw failure
		} finally {
			const result: Omit<PluginUpdateBatchSnapshot, 'sequence'> = {
				scope: 'application',
				outcome: updateError
					? committed
						? 'applied-with-issues'
						: 'retained-previous'
					: 'applied',
				phase: updateError ? (committed ? 'commit' : 'artifacts') : null,
				durationMs: performance.now() - started,
			}
			recentUpdates.record({ definitionKeys: [], batch: result })
			recentUpdates.finishUpdate(updateError)
		}
	}
	const update = async (file: string, type: 'create' | 'update' | 'delete'): Promise<void> => {
		if (closing) return
		driver.changed({ file: normalizePath(file), type, kind: 'source' })
		scripts?.observed(file)
	}
	let sourceFailure: { cause: unknown } | undefined
	let sourceFailureQueued = false
	const sourceFailed = (cause: unknown): void => {
		if (closing) return
		acceptedSources = undefined
		sourceFailure = { cause }
		if (sourceFailureQueued) return
		sourceFailureQueued = true
		// Watcher failures are application facts, even without a matching catalog definition.
		// Keep only the latest pending diagnostic while a candidate owns settlement.
		void driver
			.enqueue(async () => {
				// A candidate accepted while the failure was queued cannot acknowledge its repair.
				acceptedSources = undefined
				const failure = sourceFailure!.cause
				sourceFailure = undefined
				sourceFailureQueued = false
				const diagnostic = describeUpdateError(failure, server.config.root)
				recentUpdates.beginUpdate(diagnostic.file)
				recentUpdates.record({
					definitionKeys: [],
					batch: {
						scope: 'application',
						durationMs: 0,
						...(active
							? ({ outcome: 'retained-previous', phase: 'evaluate' } as const)
							: ({ outcome: 'failed', phase: 'application-reload' } as const)),
					},
				})
				recentUpdates.finishUpdate(diagnostic)
				report(failure)
			})
			.catch(report)
	}
	const close = (): Promise<void> =>
		(shutdown ??= (async () => {
			closing = true
			const pendingControls = cancelPendingControls()
			const drained = driver.close()
			const errors: unknown[] = []
			for (const dispose of [
				() => scripts?.close(),
				() => sources?.close(),
				() => dependencies?.close(),
				() => translationsWatch?.close(),
				() => recovery.close(),
				() => pendingControls,
				() => drained,
				() => stopObservingUpdates?.(),
				() => drainUpdateObservers(),
				() => active?.close(),
			]) {
				try {
					await dispose()
				} catch (error) {
					errors.push(error)
				}
			}
			if (errors.length > 0)
				throw new AggregateError(errors, '[host-vite] Vite shutdown failed', {
					cause: errors[0],
				})
		})())
	const applicationStatus = () => {
		const latestUpdate = recentUpdates.latestUpdate()
		return {
			state: !active ? 'unavailable' : latestUpdate?.state === 'updating' ? 'updating' : 'ready',
			latestUpdate,
		}
	}
	const lifecycle: Plugin = {
		name: 'pluxel:host',
		config(config) {
			profile = hostViteProfile(config.plugins ?? [])
			if (profile === 'production' && enableScripts)
				throw new TypeError('[host-vite] scripts is available only in development')
			const hostEnv = resolveHostEnv(process.env)
			const rawHostname = hostEnv.publicOrigin ? new URL(hostEnv.publicOrigin).hostname : undefined
			const publicHostname =
				rawHostname !== undefined && rawHostname.startsWith('[') && rawHostname.endsWith(']')
					? rawHostname.slice(1, -1)
					: rawHostname
			const existingAllowedHosts = config.server?.allowedHosts
			const allowedHosts =
				publicHostname === undefined
					? undefined
					: existingAllowedHosts === true
						? true
						: Array.from(new Set([...(existingAllowedHosts ?? []), publicHostname]))
			return {
				server: {
					host: hostEnv.hostBind ?? config.server?.host ?? '127.0.0.1',
					...(hostEnv.hostPort !== undefined ? { port: hostEnv.hostPort, strictPort: true } : {}),
					...(allowedHosts !== undefined ? { allowedHosts } : {}),
				},
			}
		},
		apply: 'serve',
		applyToEnvironment(environment) {
			return environment.name === HOST_VITE_ENVIRONMENT
		},
		async configureServer(value) {
			if (profile === 'development') await checkDevelopmentWorkspace(value.config.root)
			server = value
			installHostViteShutdown(server, close)
			dependencies = createHostDependencyWatch({
				onChange: async (file, type) => {
					if (pipeline.paraglide.tracks(file)) return
					const changes = await Promise.allSettled(
						Object.values(server.environments).map((environment) =>
							environment.pluginContainer.watchChange(file, { event: type }),
						),
					)
					const errors = changes.flatMap((result) =>
						result.status === 'rejected' ? [result.reason] : [],
					)
					if (errors.length === 1) throw errors[0]
					if (errors.length > 1)
						throw new AggregateError(errors, `[host-vite] Vite watchChange failed for ${file}`, {
							cause: errors[0],
						})
					await update(file, type)
				},
				onError: sourceFailed,
			})
			translationsWatch = createHostDependencyWatch({ onChange: update, onError: sourceFailed })
			entry = normalizePath(resolve(server.config.root, inputEntry))
			files.add(entry)
			recovery.attach(
				server,
				async (file, type) => {
					if (!pipeline.paraglide.tracks(file)) await update(file, type)
				},
				sourceFailed,
			)
			sources = createHostSourceEvaluator({
				server,
				root: server.config.root,
				onError: sourceFailed,
				onEntry: (path) => recovery.includeEntry(path),
				onChange: (change) => {
					void update(
						change.path,
						change.type === 'add' ? 'create' : change.type === 'unlink' ? 'delete' : 'update',
					).catch(report)
				},
			})
			try {
				await driver.enqueue(() => apply())
			} catch (error) {
				// Source failures can recover through watchers. A Host that cannot initialize
				// must not let Vite announce a successful first startup.
				if (profile === 'production' || error instanceof HostInitializationError) {
					const failure = error instanceof HostInitializationError ? error.cause : error
					try {
						await close()
					} catch (cleanupError) {
						throw new AggregateError(
							[failure, cleanupError],
							'[host-vite] startup and cleanup failed',
							{ cause: cleanupError },
						)
					}
					throw failure
				}
				report(error)
			}
			if (enableScripts) {
				const { attachProjectScripts } = await import('./console/attachment')
				scripts = await attachProjectScripts({
					server,
					getHost: () => active && { ctx: active.ctx, epoch: epochs.get(active)! },
					getApplicationStatus: applicationStatus,
					getUpdateStatus: driver.status,
					assertApplied: driver.assertApplied,
					isGeneratedDependency: pipeline.paraglide.isGenerated,
					control: async (action, run) => {
						await driver.control(action, run.signal)
						if (action === 'resume') pinControls = false
						if (
							action === 'pause' ||
							(action === 'apply' &&
								!driver.status().pending.files &&
								!driver.status().pending.full)
						) {
							await waitForControls(run.signal)
						}
						return { hmr: driver.status(), application: applicationStatus() }
					},
					prepare: async (_file, signal) => {
						if (driver.status().mode === 'paused') driver.assertApplied()
						await driver.settled()
						signal.throwIfAborted()
						driver.assertApplied()
					},
				})
			}
		},
		hotUpdate: {
			order: 'post',
			async handler(context) {
				if (this.environment.name !== HOST_VITE_ENVIRONMENT || closing) return undefined
				try {
					if (pipeline.paraglide.tracks(context.file)) {
						if (!translationsWatch?.covers(context.file)) await update(context.file, context.type)
						return []
					}
					scripts?.observed(context.file)
					if (sources.covers(context.file)) return undefined
					if (dependencies?.covers(context.file)) return undefined
					if (
						!files.has(context.file) &&
						!recovery.matches(context.file) &&
						!sources.covers(context.file)
					) {
						if (active && attachments.get(active)?.tracks(context.file)) {
							driver.changed({
								file: normalizePath(context.file),
								type: context.type,
								kind: 'artifact',
							})
							return []
						}
						scripts?.invalidate(context.file)
						return undefined
					}
					await update(context.file, context.type)
					return []
				} catch (error) {
					report(error)
					throw error
				}
			},
		},
		closeBundle: close,
	}
	return [
		lifecycle,
		hostViteSingletons(),
		hostEnvironment(),
		moduleBytes.plugin,
		...pipeline.plugins,
		recovery.plugin,
	]
}

async function closeFailedHost(instance: PluginHost | undefined, error: unknown): Promise<unknown> {
	try {
		await instance?.close()
		return error
	} catch (cleanupError) {
		return new AggregateError([error, cleanupError], '[host-vite] failed Host cleanup', {
			cause: error,
		})
	}
}

function withControlsProvenance(
	base: ReadonlyMap<PluginConstructor, PluginCatalogProvenance>,
	controls: HostPluginControls,
): Map<PluginConstructor, PluginCatalogProvenance> {
	return new Map(
		[...base].map(([plugin, value]) => [
			plugin,
			{
				...value,
				control: controls.metadata.get(pluginDefinitionIndexKey(plugin.definitionAddress())),
			},
		]),
	)
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise
	signal.throwIfAborted()
	return new Promise<T>((resolvePromise, rejectPromise) => {
		const onAbort = () => rejectPromise(signal.reason)
		signal.addEventListener('abort', onAbort, { once: true })
		void promise.then(
			(value): undefined => {
				signal.removeEventListener('abort', onAbort)
				resolvePromise(value)
				return undefined
			},
			(error): undefined => {
				signal.removeEventListener('abort', onAbort)
				rejectPromise(error)
				return undefined
			},
		)
	})
}

// Reuse validated node inputs only for the exact ordered definition slots.
function reuseApplication(
	fixed: ResolvedHostApplication,
	previous: HostApplicationFactory,
	next: HostApplicationFactory,
): ResolvedHostApplication | undefined {
	if (previous === next) return fixed
	const assembly = readViteAssembly(next)
	if (!assembly || assembly.assemble !== readViteAssembly(previous)?.assemble) return undefined
	const { plugins } = assembly
	if (plugins.length !== fixed.plugins.length) return undefined
	for (const [index, plugin] of plugins.entries()) {
		const original = fixed.plugins[index]!
		if (plugin === original) continue
		if (
			!pluginDefinitionAddressEqual(plugin.definitionAddress(), original.definitionAddress()) ||
			hasBoundConfig(fixed.config, plugin)
		)
			return undefined
	}
	return Object.freeze({ ...fixed, plugins })
}
