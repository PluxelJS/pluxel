import { type PluginDefinitionAddress, type PluginConstructor } from '@pluxel/core'
import type { HostViteProfile } from './profile'
import type { PluginHost, HostStartupContext } from '@pluxel/host'
import type { WorkbenchFederationProducerPlan } from '@pluxel/core/federation'
import type { ViteDevServer } from 'vite'
import type { HostViteBatch } from './driver'

/** Evaluated application catalog inputs; attachments must not infer candidates from the old Host catalog. */
export type HostViteCatalog = Readonly<{
	/** Verified compiled factory output, when the application uses modules delivery. */
	applicationModule?: string
	plugins: readonly PluginConstructor[]
	modules: Iterable<string>
	definitions: readonly PluginDefinitionAddress[]
}>

export type HostViteCandidate = Readonly<{
	commit(): undefined
	rollback(): undefined
	/** Settle consumers of the committed artifact before the Host releases the update batch. */
	afterCommit?(): Promise<void>
}>
type PreparedHostViteCandidate = {
	name: string
	commit?: () => unknown
	rollback(): unknown
	afterCommit?: () => Promise<void>
	committed?: boolean
}

/** Methods are captured with their creating owner when attach resolves. */
export type HostViteAttachment = Readonly<{
	dispose?(): void | Promise<void>
	/** Synchronous boolean, true only for source files owned by this attachment. */
	tracks?(file: string): boolean
	/** Prepare privately; commit synchronously at graph acceptance, before new Plugin startup. Roll back only before acceptance. */
	prepareCandidate?(catalog: HostViteCatalog, batch?: HostViteBatch): Promise<HostViteCandidate>
	/** Optional synchronous hook invoked right after the attached Host finishes `host.start()`. */
	afterStart?(): void
}>

export type HostViteTranslationProject = Readonly<{
	packageRoot: string
	fingerprint: string
	watchRoots: readonly string[]
	matchesSource(file: string): boolean
}>

export type HostViteProducerCompilation = Readonly<{
	sources: readonly string[]
	i18n?: readonly HostViteTranslationProject[]
	plan: WorkbenchFederationProducerPlan
	root: string
}>

export type HostViteContentCompilation = Readonly<{
	contentSet: unknown
	digest: string
	bytes: Uint8Array
	root: string
	sources: readonly string[]
}>

/** Compilation facts available to Vite attachments for the current catalog candidate. */
export type HostViteSemantics = Readonly<{
	builtDefinitionModules(modules: Iterable<string>): ReadonlyMap<string, ReadonlySet<string>>
	workbenchCompilations(
		definitions?: ReadonlySet<string>,
	): Promise<readonly HostViteProducerCompilation[]>
	workbenchContentCompilations(
		definitions?: ReadonlySet<string>,
	): Promise<readonly HostViteContentCompilation[]>
	/** Omit changed files when the whole compilation needs validation. */
	invalidateWorkbench(changedFiles?: readonly string[]): void
}>

/** Vite plugin API for resources attached after Host preparation and before Plugin activation. */
export type HostVitePluginApi = Readonly<{
	pluxelHost: Readonly<{
		/** Runs in resolved Vite plugin order for every Host, including replacement and compensation. */
		attach(
			input: Readonly<{
				host: PluginHost
				server: ViteDevServer
				/** Owned by the execution entry, including package selection and artifact strictness. */
				startup: HostStartupContext
				profile: HostViteProfile
				semantics: HostViteSemantics
				/** Exact evaluated modules and selected definitions for this candidate. */
				catalog: HostViteCatalog
			}>,
		):
			| void
			| (() => void | Promise<void>)
			| HostViteAttachment
			| Promise<void | (() => void | Promise<void>) | HostViteAttachment>
	}>
}>

export async function attachHostVitePlugins(
	host: PluginHost,
	server: ViteDevServer,
	semantics: HostViteSemantics,
	initialCatalog: HostViteCatalog,
	profile: HostViteProfile,
	startup: HostStartupContext,
): Promise<
	Readonly<{
		tracks(file: string): boolean
		prepareCandidate(catalog: HostViteCatalog, batch?: HostViteBatch): Promise<HostViteCandidate>
		afterStart(): void
	}>
> {
	const attachments: Array<{ name: string; attachment: HostViteAttachment }> = []
	const attachmentSemantics: HostViteSemantics = Object.freeze({
		builtDefinitionModules: semantics.builtDefinitionModules.bind(semantics),
		workbenchCompilations: semantics.workbenchCompilations.bind(semantics),
		workbenchContentCompilations: semantics.workbenchContentCompilations.bind(semantics),
		invalidateWorkbench: semantics.invalidateWorkbench.bind(semantics),
	})
	for (const plugin of server.config.plugins) {
		const api = (plugin.api as Partial<HostVitePluginApi> | undefined)?.pluxelHost
		if (!api) continue
		if (typeof api.attach !== 'function')
			throw new TypeError(`[host-vite] ${plugin.name}: api.pluxelHost.attach must be a function`)
		const result = await api.attach({
			host,
			server,
			semantics: attachmentSemantics,
			catalog: initialCatalog,
			profile,
			startup,
		})
		if (result === undefined) continue
		const attachment = typeof result === 'function' ? { dispose: result } : result
		if (!attachment || typeof attachment !== 'object') {
			throw new TypeError(
				`[host-vite] ${plugin.name}: attach must return cleanup or a development attachment`,
			)
		}
		const disposeCallback = attachment.dispose
		if (disposeCallback !== undefined && typeof disposeCallback !== 'function')
			throw new TypeError(`[host-vite] ${plugin.name}: attachment dispose must be a function`)
		if (disposeCallback) {
			const dispose = () => disposeCallback.call(attachment)
			try {
				host.ctx.effects.defer(dispose)
			} catch (error) {
				try {
					await dispose()
				} catch (cleanupError) {
					throw new AggregateError([error, cleanupError], '[host-vite] attachment cleanup failed', {
						cause: cleanupError,
					})
				}
				throw error
			}
		}
		const tracks = attachment.tracks
		const prepareCandidate = attachment.prepareCandidate
		const afterStart = attachment.afterStart
		if (
			(tracks !== undefined && typeof tracks !== 'function') ||
			(prepareCandidate !== undefined && typeof prepareCandidate !== 'function')
		)
			throw new TypeError(
				`[host-vite] ${plugin.name}: attachment tracks and prepareCandidate must be functions`,
			)
		if (afterStart !== undefined && typeof afterStart !== 'function')
			throw new TypeError(`[host-vite] ${plugin.name}: attachment afterStart must be a function`)
		attachments.push({
			name: plugin.name,
			attachment: {
				tracks: tracks?.bind(attachment),
				prepareCandidate: prepareCandidate?.bind(attachment),
				afterStart: afterStart?.bind(attachment),
			},
		})
	}
	const observeAsyncSettlement = (
		result: PromiseLike<unknown>,
		tag = 'InvalidViteCandidate',
	): void => {
		const settled = Promise.resolve(result).then((): undefined => undefined)
		// The invalid callback has already begun work. Supervise it immediately and drain it
		// with its creating Host, preserving a later rejection instead of leaking or awaiting commit.
		void settled.catch(() => {})
		host.ctx.effects.defer(() => settled, { tag, phase: 'shutdown' })
	}
	let started = false
	return Object.freeze({
		afterStart(): void {
			if (started) return
			started = true
			const errors: unknown[] = []
			for (const { name, attachment } of attachments) {
				if (attachment.afterStart === undefined) continue
				try {
					const result: unknown = attachment.afterStart()
					if (result !== undefined) {
						if (isPromiseLike(result)) observeAsyncSettlement(result, 'InvalidViteAfterStart')
						throw new TypeError(
							`[host-vite] ${name}: attachment afterStart must return undefined synchronously`,
						)
					}
				} catch (error) {
					errors.push(error)
				}
			}
			if (errors.length > 0)
				throw new AggregateError(errors, '[host-vite] attachment afterStart failed', {
					cause: errors[0],
				})
		},
		tracks: (file: string) =>
			attachments.some(({ name, attachment }) => {
				if (attachment.tracks === undefined) return false
				const result: unknown = attachment.tracks(file)
				if (typeof result === 'boolean') return result
				if (isPromiseLike(result)) observeAsyncSettlement(result, 'InvalidViteTracks')
				throw new TypeError(
					`[host-vite] ${name}: tracks(${file}) must return a boolean synchronously`,
				)
			}),
		async prepareCandidate(catalog, batch) {
			const prepared: PreparedHostViteCandidate[] = []
			try {
				for (const { name, attachment } of attachments) {
					if (attachment.prepareCandidate === undefined) continue
					const candidate = await attachment.prepareCandidate(catalog, batch)
					if (!candidate || typeof candidate !== 'object')
						throw new TypeError(
							`[host-vite] ${name}: prepareCandidate must return synchronous commit() and rollback()`,
						)
					const rollback = candidate.rollback
					if (typeof rollback !== 'function')
						throw new TypeError(
							`[host-vite] ${name}: prepareCandidate must return synchronous commit() and rollback()`,
						)
					const owned: PreparedHostViteCandidate = { name, rollback: rollback.bind(candidate) }
					prepared.push(owned)
					const commit = candidate.commit
					if (typeof commit !== 'function')
						throw new TypeError(
							`[host-vite] ${name}: prepareCandidate must return synchronous commit() and rollback()`,
						)
					owned.commit = commit.bind(candidate)
					const afterCommit = candidate.afterCommit
					if (afterCommit !== undefined && typeof afterCommit !== 'function')
						throw new TypeError(`[host-vite] ${name}: candidate afterCommit must be a function`)
					owned.afterCommit = afterCommit?.bind(candidate)
				}
			} catch (error) {
				const errors = settleCandidates(prepared.toReversed(), 'rollback', observeAsyncSettlement)
				if (errors.length > 0)
					throw new AggregateError(
						[error, ...errors],
						'[host-vite] candidate preparation cleanup failed',
						{ cause: error },
					)
				throw error
			}
			let state: 'prepared' | 'committed' | 'discarded' = 'prepared'
			let settlement: Promise<void> | undefined
			return Object.freeze({
				commit(): undefined {
					if (state !== 'prepared') return
					state = 'committed'
					const errors = settleCandidates(prepared, 'commit', observeAsyncSettlement)
					if (errors.length > 0)
						throw new AggregateError(errors, '[host-vite] candidate commit failed', {
							cause: errors[0],
						})
				},
				rollback(): undefined {
					if (state !== 'prepared') return
					state = 'discarded'
					const errors = settleCandidates(prepared.toReversed(), 'rollback', observeAsyncSettlement)
					if (errors.length > 0)
						throw new AggregateError(errors, '[host-vite] candidate rollback failed', {
							cause: errors[0],
						})
				},
				async afterCommit() {
					if (state !== 'committed') return
					settlement ??= (async () => {
						const results = await Promise.allSettled(
							prepared
								.filter((candidate) => candidate.committed)
								.map(async (candidate) => {
									await candidate.afterCommit?.()
								}),
						)
						const errors = results.flatMap((result) =>
							result.status === 'rejected' ? [result.reason] : [],
						)
						if (errors.length > 0)
							throw new AggregateError(errors, '[host-vite] candidate afterCommit failed', {
								cause: errors[0],
							})
					})()
					await settlement
				},
			})
		},
	})
}

function settleCandidates(
	candidates: readonly PreparedHostViteCandidate[],
	action: 'commit' | 'rollback',
	observeAsync: (result: PromiseLike<unknown>) => void,
): unknown[] {
	const errors: unknown[] = []
	for (const candidate of candidates) {
		const { name } = candidate
		try {
			const callback = candidate[action]
			if (callback === undefined)
				throw new TypeError(`[host-vite] ${name}: candidate ${action} is unavailable`)
			const result = callback()
			if (result !== undefined) {
				if (isPromiseLike(result)) observeAsync(result)
				throw new TypeError(
					`[host-vite] ${name}: candidate ${action} must return undefined synchronously`,
				)
			}
			if (action === 'commit') candidate.committed = true
		} catch (error) {
			errors.push(error)
		}
	}
	return errors
}

function isPromiseLike(result: unknown): result is PromiseLike<unknown> {
	return (
		result !== null &&
		(typeof result === 'object' || typeof result === 'function') &&
		'then' in result &&
		typeof result.then === 'function'
	)
}
