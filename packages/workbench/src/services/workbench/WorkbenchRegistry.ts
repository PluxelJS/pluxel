import { enterOwnerInvocation } from '@pluxel/core/invocation'
import {
	BasePlugin,
	formatPluginDefinitionReference,
	formatPluginNodeReference,
	parsePluginNodeAddress,
	pluginDefinitionAddressEqual,
	pluginNodeIndexKey,
	type Context,
	type PluginContext,
	type PluginNodeAddress,
	type PluginNodeSlot,
} from '@pluxel/core'
import type { CoreCommitPublication, CorePluginLifecycleHooks } from '@pluxel/core/host'
import { randomUUID } from 'node:crypto'
import {
	parseWorkbenchDeclarationIdentity,
	parseWorkbenchOpenableIdentity,
	workbenchOpenableIdentityEqual,
	type WorkbenchAttachmentDeclarationIdentity,
	type WorkbenchAttachmentPlacementIdentity,
	type WorkbenchDeclarationIdentity,
	type WorkbenchContentIdentity,
	type WorkbenchViewDeclarationIdentity,
} from '@pluxel/core/federation'
import {
	assertOwnerInvocationOpen,
	getPluginGenerationContext,
	isPluginInitializing,
	requirePluginService,
} from '@pluxel/core/internal'
import { RpcTarget } from 'capnweb'
import {
	readWorkbenchDefinition,
	readWorkbenchDefinitionIcons,
	readWorkbenchDescriptor,
	type AnyWorkbenchDefinition,
	type WorkbenchAttachmentOpenContext,
	type WorkbenchContentFactory,
	type WorkbenchDefinitionMetadata,
	type WorkbenchDescriptorMetadata,
	type WorkbenchEntry,
	type WorkbenchPlacement,
	type WorkbenchPrincipal,
	type WorkbenchPublication,
	type WorkbenchPublishBindings,
	type WorkbenchTargetFactory,
	type WorkbenchViewOpenContext,
} from '../../workbench/definition.ts'
import {
	compileWorkbenchRoute,
	isWorkbenchRouteParameter,
	matchWorkbenchRoute,
	workbenchRoutesOverlap,
	type CompiledWorkbenchRoute,
} from '../../workbench/routes.ts'
import {
	collectPlacementIcons,
	type WorkbenchIconGlyph,
	type WorkbenchIconGlyphMap,
} from '../../workbench/icon-glyph.ts'
import { readWorkbenchEntryLink } from '../../workbench/shortcuts.ts'
import type {
	WorkbenchFederatedViewRef,
	WorkbenchFederatedViewUnavailable,
	WorkbenchLayout,
	WorkbenchLayoutEntry,
	WorkbenchLayoutTarget,
	WorkbenchOpenEntryFailureCode,
	WorkbenchOpenEntryInput,
	WorkbenchInternalOpenEntryResult,
	WorkbenchOpenedViewRoots,
	WorkbenchContentLayoutEntry,
	WorkbenchReadyFederatedLayoutEntry,
	WorkbenchUnavailableFederatedLayoutEntry,
} from '../../workbench/client-protocol.ts'
import type { WorkbenchArtifactLookup } from './WorkbenchArtifactService.ts'
import type {
	WorkbenchContentArtifactLookup,
	WorkbenchResolvedContentArtifact,
} from './WorkbenchContentArtifactService.ts'
import type { WorkbenchProducerStatusLookup } from './WorkbenchProducerStatusService.ts'
import {
	prepareWorkbenchContentContract,
	validateWorkbenchContentBinding,
	type WorkbenchContentContract,
} from './WorkbenchContentPresentation.ts'
import { WorkbenchContentTarget, attachWorkbenchContentTarget } from './WorkbenchContentTarget.ts'
import { readInitialWorkbenchState, WorkbenchStateTarget } from './WorkbenchStateTarget.ts'

const OPEN_ENTRY_TIMEOUT_MS = 15_000
const MAX_OPEN_ENTRIES_PER_SESSION = 64
const PROFILE_VERSION = 1 as const

class InvalidWorkbenchTargetError extends TypeError {
	override readonly name = 'InvalidWorkbenchTargetError'
	readonly code = 'invalid_target'
}
class ReusedWorkbenchTargetError extends TypeError {
	override readonly name = 'ReusedWorkbenchTargetError'
	readonly code = 'reused_target'
}

type PublishedView = Readonly<{
	kind: 'view'
	metadata: Extract<WorkbenchDescriptorMetadata, { kind: 'view' }>
	factory: (context: WorkbenchViewOpenContext) => unknown
}>

type PublishedAttachment = Readonly<{
	kind: 'attachment'
	metadata: Extract<WorkbenchDescriptorMetadata, { kind: 'attachment' }>
	factory: (context: WorkbenchAttachmentOpenContext) => RpcTarget | Promise<RpcTarget>
}>

type PublishedAttachmentPlacement = Readonly<{
	kind: 'attachment-placement'
	metadata: Extract<WorkbenchDescriptorMetadata, { kind: 'attachment-placement' }>
	providerOwner: PluginContext
	providerSlot: PluginNodeSlot
	providerKey: string
	consumerFactory?: WorkbenchTargetFactory<any>
}>

type PublishedContent = Readonly<{
	kind: 'content'
	metadata: Extract<WorkbenchDescriptorMetadata, { kind: 'content' }>
	contract: WorkbenchContentContract
	factory?: WorkbenchContentFactory<any>
}>

type PublishedEntry =
	| PublishedView
	| PublishedAttachment
	| PublishedAttachmentPlacement
	| PublishedContent

type PublishedTarget = Readonly<{
	owner: PluginContext
	ownerSlot: PluginNodeSlot
	lifetime: AbortController
	definition: AnyWorkbenchDefinition
	metadata: WorkbenchDefinitionMetadata
	icons?: WorkbenchIconGlyphMap
	entries: ReadonlyMap<string, PublishedEntry>
	routes: readonly { key: string; compiled: CompiledWorkbenchRoute }[]
}>

type OpenCandidate = Readonly<{
	target: PublishedTarget
	entry: PublishedView | PublishedAttachmentPlacement | PublishedContent
	layoutEntry: WorkbenchLayoutEntry
	params: Readonly<Record<string, string>>
	content?: WorkbenchResolvedContentArtifact
}>

type WorkbenchFederatedAvailability =
	| Pick<WorkbenchReadyFederatedLayoutEntry, 'federatedViewRef'>
	| Pick<WorkbenchUnavailableFederatedLayoutEntry, 'federatedViewUnavailable'>

export type WorkbenchRegistryRevisionCause = 'publication' | 'producer-status'

export class WorkbenchRegistry {
	readonly lifecycleHooks: CorePluginLifecycleHooks
	private revisionValue = 0
	private structuralRevisionValue = 0
	private readonly publicationsByContext = new WeakMap<PluginContext, PublishedTarget>()
	private readonly publicationsBySlot = new Map<
		PluginNodeSlot,
		Map<PluginContext, PublishedTarget>
	>()
	private readonly activeBySlot = new Map<PluginNodeSlot, PublishedTarget>()
	private readonly listeners = new Set<
		(revision: number, cause: WorkbenchRegistryRevisionCause) => void
	>()
	private readonly exportedRoots = new WeakSet<RpcTarget>()

	constructor(
		private readonly root: Context,
		private readonly artifacts: WorkbenchArtifactLookup,
		private readonly content: WorkbenchContentArtifactLookup,
		private readonly producerStatus: WorkbenchProducerStatusLookup,
	) {
		this.lifecycleHooks = Object.freeze({
			publishCommit: (publication) => {
				this.commitPublication(publication)
				return undefined
			},
		})
		this.producerStatus.subscribe(() => this.bump('producer-status'))
	}

	get revision(): number {
		return this.revisionValue
	}

	/** @internal Assertive test drivers use object identity to reject stale authored entries. */
	hasPublishedEntry(targetAddress: PluginNodeAddress, entry: WorkbenchEntry): boolean {
		const address = parsePluginNodeAddress(targetAddress)
		const pluginService = requirePluginService(this.root)
		const slot = pluginService.resolvePluginNode(address)
		const publication = slot ? this.activeBySlot.get(slot) : undefined
		if (!publication) return false
		const metadata = readWorkbenchDescriptor(entry)
		return publication.entries.get(metadata.key)?.metadata === metadata
	}

	publish<const Definition extends AnyWorkbenchDefinition>(
		owner: Context,
		definition: Definition,
		...bindings: WorkbenchPublishBindings<Definition>
	): WorkbenchPublication<Definition> {
		const pluginOwner = requirePluginContext(owner)
		assertOwnerInvocationOpen(pluginOwner)
		if (!isPluginInitializing(pluginOwner)) {
			throw new Error('[workbench] Workbench.publish() can only be called during Plugin init()')
		}
		if (this.publicationsByContext.has(pluginOwner)) {
			throw new Error('[workbench] a Plugin generation can publish only once')
		}

		const publication = this.preparePublication(pluginOwner, definition, bindings)
		this.validateCandidate(publication)

		let byContext = this.publicationsBySlot.get(publication.ownerSlot)
		if (!byContext) {
			byContext = new Map()
			this.publicationsBySlot.set(publication.ownerSlot, byContext)
		}

		byContext.set(pluginOwner, publication)
		this.publicationsByContext.set(pluginOwner, publication)

		try {
			owner.effects.defer(() => this.withdraw(publication))
		} catch (error) {
			this.withdraw(publication)
			throw error
		}
		return Object.freeze<WorkbenchPublication<Definition>>({
			link: (key, params) => {
				assertOwnerInvocationOpen(pluginOwner)
				if (this.publicationsByContext.get(pluginOwner) !== publication)
					throw new Error('[workbench] this publication has been withdrawn')
				const entry = publication.entries.get(key)
				if (!entry || entry.kind === 'attachment') {
					throw new TypeError(
						`[workbench] ${formatPluginNodeReference(pluginOwner.pluginInfo.nodeAddress)} has no published tab or route "${key}"`,
					)
				}
				const location = entryLinkLocation(entry.metadata.placement, params)
				const occupiedBy =
					location === undefined
						? undefined
						: publication.routes.find(({ compiled }) => compiled.path === location)?.key
				if (occupiedBy !== undefined)
					throw new TypeError(
						`[workbench] link for "${key}" resolves to static route ${location} owned by ${occupiedBy}`,
					)
				return readWorkbenchEntryLink({
					target: pluginOwner.pluginInfo.nodeAddress,
					entryKey: key,
					...(location === undefined ? {} : { location }),
				})
			},
		})
	}

	subscribe(
		listener: (revision: number, cause: WorkbenchRegistryRevisionCause) => void,
	): () => void {
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}

	getLayout(targetAddress: PluginNodeAddress | null): WorkbenchLayout {
		if (targetAddress === null) return this.getGlobalLayout()
		const address = parsePluginNodeAddress(targetAddress)
		const pluginService = requirePluginService(this.root)
		const slot = pluginService.resolvePluginNode(address)
		const publication = slot ? this.activeBySlot.get(slot) : undefined
		const target = this.describeTarget(address, publication)
		const entries = publication
			? this.layoutEntries(
					publication,
					[...publication.entries.values()].filter(
						(entry): entry is PublishedView | PublishedAttachmentPlacement | PublishedContent =>
							entry.kind !== 'attachment',
					),
				)
			: []
		const icons = publication
			? collectLayoutIcons(entries.map((layoutEntry) => ({ layoutEntry, publication })))
			: undefined
		return Object.freeze({
			profile: PROFILE_VERSION,
			revision: this.revisionValue,
			target,
			entries: Object.freeze(entries),
			...(icons === undefined ? {} : { icons }),
		})
	}

	async openEntry(
		principal: WorkbenchPrincipal,
		sessionSignal: AbortSignal,
		input: WorkbenchOpenEntryInput,
		opened: Set<OpenedEntryLease>,
	): Promise<WorkbenchInternalOpenEntryResult> {
		if (
			input.layoutRevision < this.structuralRevisionValue ||
			input.layoutRevision > this.revisionValue
		) {
			return failure('layout_changed')
		}

		const candidate = this.resolveOpenCandidate(input)
		if (!candidate) return failure('target_unavailable')
		if (sessionSignal.aborted) return failure('target_unavailable')
		const federatedViewRef =
			candidate.entry.kind === 'content'
				? undefined
				: 'federatedViewRef' in candidate.layoutEntry
					? candidate.layoutEntry.federatedViewRef
					: undefined
		if (candidate.entry.kind !== 'content' && !federatedViewRef) {
			return failure('target_unavailable')
		}
		if (
			candidate.entry.kind === 'content' &&
			candidate.entry.contract.presentation.slots.length === 0
		) {
			let ownerLease: { dispose(): void } | undefined
			try {
				ownerLease = enterOwnerInvocation(candidate.target.owner, sessionSignal)
				if (sessionSignal.aborted) return failure('target_unavailable')
				const content = candidate.content
				if (!content || !('contentRef' in candidate.layoutEntry)) {
					return failure('target_unavailable')
				}
				return Object.freeze({
					ok: true as const,
					value: Object.freeze({
						kind: 'content' as const,
						mode: 'static' as const,
						params: candidate.params,
						contentRef: candidate.layoutEntry.contentRef,
						plan: content.plan,
					}),
				})
			} catch (error) {
				if (sessionSignal.aborted || isOwnerClosed(error)) {
					return failure('target_unavailable')
				}
				throw error
			} finally {
				ownerLease?.dispose()
			}
		}
		if (opened.size >= MAX_OPEN_ENTRIES_PER_SESSION) return failure('quota_exceeded')

		const lease = new OpenedEntryLease(
			opened,
			AbortSignal.any([sessionSignal, candidate.target.lifetime.signal]),
		)
		opened.add(lease)
		let timedOut = false
		const timeout = setTimeout(() => {
			timedOut = true
			lease.abort(new Error('Workbench entry factory timed out'))
		}, OPEN_ENTRY_TIMEOUT_MS)

		try {
			if (candidate.entry.kind === 'content') {
				const ownerLease = enterOwnerInvocation(candidate.target.owner, lease.signal)
				lease.adoptOwner(ownerLease)
				const content = candidate.content
				if (!content || !('contentRef' in candidate.layoutEntry) || !candidate.entry.factory) {
					lease.close()
					return failure('target_unavailable')
				}
				const root = new WorkbenchContentTarget(
					candidate.entry.contract,
					candidate.target.owner.logger,
					(reason) => lease.abort(reason),
				)
				lease.reserve(root)
				const context = Object.freeze({
					principal,
					params: candidate.params,
					signal: lease.signal,
				})
				const factory = candidate.entry.factory
				const pending = Promise.resolve().then(() => factory(context as never))
				const binding = validateWorkbenchContentBinding(
					candidate.entry.contract,
					await raceAbort(pending, lease.signal),
				)
				attachWorkbenchContentTarget(root, binding)
				lease.activate([root])
				return Object.freeze({
					ok: true as const,
					value: Object.freeze({
						kind: 'content' as const,
						mode: 'interactive' as const,
						params: candidate.params,
						contentRef: candidate.layoutEntry.contentRef,
						plan: content.plan,
						presentation: candidate.entry.contract.presentation,
						root,
					}),
				})
			}
			if (candidate.entry.kind === 'view') {
				const viewEntry = candidate.entry
				const ownerLease = enterOwnerInvocation(candidate.target.owner, lease.signal)
				lease.adoptOwner(ownerLease)
				const publisher = pluginNodeIndexKey(candidate.target.owner.pluginInfo.nodeAddress)
				const owner = candidate.target.owner
				const entryKey = viewEntry.metadata.key
				const view = await this.invokeFactory(
					viewEntry.factory,
					Object.freeze({ principal, params: candidate.params, signal: lease.signal }),
					lease,
					(value): WorkbenchOpenedViewRoots => {
						if (!viewEntry.metadata.hasState) {
							return { api: this.reserveApi(value, publisher, lease) }
						}
						if (value instanceof RpcTarget) {
							throw new TypeError('[workbench] State View factory must return { store, api? }')
						}
						const result = readPlainRecord(value, 'State View factory result')
						if (
							!Object.hasOwn(result, 'store') ||
							Object.keys(result).some((key) => key !== 'store' && key !== 'api')
						) {
							throw new TypeError('[workbench] State View factory must return { store, api? }')
						}
						const api = Object.hasOwn(result, 'api')
							? this.reserveApi(result.api, publisher, lease)
							: undefined
						const bridge = new WorkbenchStateTarget((error) => {
							owner.logger.error('Workbench View state delivery failed ({entry})', {
								error,
								node: publisher,
								entry: entryKey,
							})
							lease.abort(error)
						})
						lease.reserve(bridge)
						const state = Object.freeze({
							initial: readInitialWorkbenchState(bridge, result.store),
							revision: 0 as const,
							bridge,
						})
						return api ? { api, state } : { state }
					},
				)
				lease.activate([
					...(view.api ? [view.api] : []),
					...(view.state ? [view.state.bridge] : []),
				])
				if ('contentRef' in candidate.layoutEntry || federatedViewRef === undefined) {
					throw new Error('Workbench View resolved a Workbench Content layout entry')
				}
				return Object.freeze({
					ok: true as const,
					value: Object.freeze({
						kind: 'local' as const,
						...view,
						params: candidate.params,
						federatedViewRef,
					}),
				})
			}

			const providerPublication = this.publicationsByContext.get(candidate.entry.providerOwner)
			const activeProvider = this.activeBySlot.get(candidate.entry.providerSlot)
			const providerEntry = providerPublication?.entries.get(candidate.entry.providerKey)
			if (
				!providerPublication ||
				providerPublication !== activeProvider ||
				providerEntry?.kind !== 'attachment'
			) {
				lease.close()
				return failure('target_unavailable')
			}

			const providerOwnerLease = enterOwnerInvocation(providerPublication.owner, lease.signal)
			const consumerOwnerLease = enterOwnerInvocation(candidate.target.owner, lease.signal)
			lease.adoptOwner(providerOwnerLease)
			lease.adoptOwner(consumerOwnerLease)
			const providerContext: WorkbenchAttachmentOpenContext = Object.freeze({
				principal,
				params: candidate.params,
				signal: lease.signal,
				consumer: Object.freeze({ node: candidate.target.owner.pluginInfo.nodeAddress }),
			})
			const consumerContext: WorkbenchViewOpenContext = Object.freeze({
				principal,
				params: candidate.params,
				signal: lease.signal,
			})
			const roots = await Promise.all([
				this.runFactory(
					providerEntry.factory,
					providerContext,
					lease,
					pluginNodeIndexKey(providerPublication.owner.pluginInfo.nodeAddress),
				),
				...(candidate.entry.consumerFactory
					? [
							this.runFactory(
								candidate.entry.consumerFactory,
								consumerContext,
								lease,
								pluginNodeIndexKey(candidate.target.owner.pluginInfo.nodeAddress),
							),
						]
					: []),
			])
			const provider = roots[0]!
			const consumer = roots[1]
			lease.activate(roots)
			if ('contentRef' in candidate.layoutEntry || federatedViewRef === undefined) {
				throw new Error('Workbench Attachment resolved a Workbench Content layout entry')
			}
			return Object.freeze({
				ok: true as const,
				value: Object.freeze({
					kind: 'attachment' as const,
					provider,
					...(consumer ? { consumer } : {}),
					params: candidate.params,
					federatedViewRef,
				}),
			})
		} catch (error) {
			lease.close()
			if (
				!timedOut &&
				(sessionSignal.aborted || candidate.target.lifetime.signal.aborted || isOwnerClosed(error))
			) {
				return failure('target_unavailable')
			}
			const code: WorkbenchOpenEntryFailureCode = timedOut
				? 'factory_timeout'
				: error instanceof InvalidWorkbenchTargetError
					? 'invalid_target'
					: error instanceof ReusedWorkbenchTargetError
						? 'reused_target'
						: 'factory_failed'
			const diagnosticId = randomUUID()
			candidate.target.owner.logger.error('Workbench entry factory failed ({entry}, {code})', {
				error,
				diagnosticId,
				code,
				node: pluginNodeIndexKey(candidate.target.owner.pluginInfo.nodeAddress),
				entry: candidate.entry.metadata.key,
				stage: 'openEntry.factory',
			})
			return failure(code, diagnosticId)
		} finally {
			clearTimeout(timeout)
		}
	}

	private preparePublication<const Definition extends AnyWorkbenchDefinition>(
		owner: PluginContext,
		definition: Definition,
		bindings: readonly unknown[],
	): PublishedTarget {
		const metadata = readWorkbenchDefinition(definition)
		if (!pluginDefinitionAddressEqual(owner.pluginInfo.definitionAddress, metadata.owner)) {
			throw new TypeError(
				`[workbench] definition owner ${formatPluginDefinitionReference(metadata.owner)} does not match publishing Plugin ${formatPluginDefinitionReference(owner.pluginInfo.definitionAddress)}`,
			)
		}
		const expectedKeys = metadata.entries
			.filter((entry) => entry.kind !== 'content' || Object.keys(entry.slots).length > 0)
			.map((entry) => entry.key)
			.sort()
		if (expectedKeys.length === 0 && bindings.length > 0) {
			throw new TypeError('[workbench] bindings must be omitted for a binding-free definition')
		}
		if (expectedKeys.length > 0 && bindings.length !== 1) {
			throw new TypeError('[workbench] bindings are required for a definition with bound entries')
		}
		const bindingRecord =
			expectedKeys.length === 0 ? Object.create(null) : readPlainRecord(bindings[0], 'bindings')
		const actualKeys = Object.keys(bindingRecord).sort()
		if (!sameStrings(expectedKeys, actualKeys)) {
			const missing = expectedKeys.filter((key) => !actualKeys.includes(key))
			const extra = actualKeys.filter((key) => !expectedKeys.includes(key))
			throw new TypeError(
				`[workbench] bindings must exactly match definition` +
					`${missing.length > 0 ? `; missing: ${missing.join(', ')}` : ''}` +
					`${extra.length > 0 ? `; extra: ${extra.join(', ')}` : ''}`,
			)
		}

		const entries = new Map<string, PublishedEntry>()
		for (const descriptor of metadata.entries) {
			const binding = bindingRecord[descriptor.key]
			switch (descriptor.kind) {
				case 'content': {
					const descriptorIdentity = parseWorkbenchOpenableIdentity({
						kind: 'content',
						owner: owner.pluginInfo.definitionAddress,
						key: descriptor.key,
					}) as WorkbenchContentIdentity
					const resolved = this.content.resolveContent(
						owner.pluginInfo.definitionAddress,
						descriptorIdentity,
						descriptor.slots,
					)
					if (!resolved) {
						throw new TypeError(
							`[workbench] no committed Content artifact for Content "${descriptor.key}"`,
						)
					}
					const contract = prepareWorkbenchContentContract(descriptor.slots, resolved.plan)
					const interactive = contract.presentation.slots.length > 0
					entries.set(
						descriptor.key,
						Object.freeze({
							kind: 'content',
							metadata: descriptor,
							contract,
							...(interactive
								? { factory: requireContentFactory(binding, `bindings.${descriptor.key}`) }
								: {}),
						}),
					)
					break
				}
				case 'view': {
					entries.set(
						descriptor.key,
						Object.freeze({
							kind: 'view',
							metadata: descriptor,
							factory: requireFactory(binding, `bindings.${descriptor.key}`),
						}),
					)
					break
				}
				case 'attachment': {
					entries.set(
						descriptor.key,
						Object.freeze({
							kind: 'attachment',
							metadata: descriptor,
							factory: requireFactory(binding, `bindings.${descriptor.key}`),
						}),
					)
					break
				}
				case 'attachment-placement': {
					entries.set(descriptor.key, this.prepareAttachmentPlacement(owner, descriptor, binding))
					break
				}
			}
		}

		const icons = readWorkbenchDefinitionIcons(definition)
		return Object.freeze({
			owner,
			ownerSlot: owner.pluginInfo.nodeSlot,
			lifetime: new AbortController(),
			definition,
			metadata,
			...(icons === undefined ? {} : { icons }),
			entries,
			routes: compilePublishedRoutes(owner.pluginInfo.nodeAddress, entries),
		})
	}

	private prepareAttachmentPlacement(
		owner: PluginContext,
		metadata: Extract<WorkbenchDescriptorMetadata, { kind: 'attachment-placement' }>,
		binding: unknown,
	): PublishedAttachmentPlacement {
		const consumer = formatPluginNodeReference(owner.pluginInfo.nodeAddress)
		const bindingPath = `${consumer} bindings.${metadata.key}`
		const providerMetadata = readWorkbenchDescriptor(metadata.provider)
		if (providerMetadata.kind !== 'attachment') {
			throw new TypeError(`[workbench] ${bindingPath} has an invalid provider descriptor`)
		}
		const expected = `expected ${describeAttachment(providerMetadata)}`
		const record = readPlainRecord(binding, `${bindingPath} (${expected})`)
		const keys = Object.keys(record).sort()
		if (
			!sameStrings(keys, record.consumer === undefined ? ['provider'] : ['consumer', 'provider'])
		) {
			throw new TypeError(
				`[workbench] ${bindingPath} must contain provider and optional consumer only (${expected})`,
			)
		}
		if (!(record.provider instanceof BasePlugin)) {
			throw new TypeError(
				`[workbench] ${bindingPath}.provider must be a Plugin dependency (${expected})`,
			)
		}
		const providerOwner = requirePluginContext(getPluginGenerationContext(record.provider))
		const providerSlot = providerOwner.pluginInfo.nodeSlot
		const bound = formatPluginNodeReference(providerOwner.pluginInfo.nodeAddress)
		if (
			!requirePluginService(this.root).graph.hasRequiredDependency(
				owner.pluginInfo.nodeSlot,
				providerSlot,
			)
		) {
			throw new TypeError(
				`[workbench] ${bindingPath}.provider must be a direct required dependency (${expected}, bound ${bound})`,
			)
		}

		const providerPublication = this.publicationsByContext.get(providerOwner)
		const providerEntry = providerPublication?.entries.get(providerMetadata.key)
		if (providerEntry?.kind !== 'attachment') {
			const published = providerEntry
				? `published a ${providerEntry.kind} with that key`
				: `did not publish that entry`
			throw new TypeError(
				`[workbench] ${bindingPath}.provider ${expected}, but ${bound} ${published}`,
			)
		}
		const published = providerEntry.metadata
		if (
			providerMetadata.moduleUrl !== published.moduleUrl ||
			providerMetadata.renderer !== published.renderer
		) {
			throw new TypeError(
				`[workbench] ${bindingPath}.provider ${expected}, but ${bound} published a different declaration: ${describeAttachment(published)}`,
			)
		}

		return Object.freeze({
			kind: 'attachment-placement',
			metadata,
			providerOwner,
			providerSlot,
			providerKey: providerMetadata.key,
			...(record.consumer === undefined
				? {}
				: {
						consumerFactory: requireFactory(
							record.consumer,
							`${bindingPath}.consumer (${expected}, bound ${bound})`,
						),
					}),
		})
	}

	private validateCandidate(candidate: PublishedTarget): void {
		let defaultTabKey: string | undefined
		for (const entry of candidate.entries.values()) {
			if (
				entry.kind !== 'attachment' &&
				entry.metadata.placement.kind === 'tab' &&
				entry.metadata.placement.default
			) {
				if (defaultTabKey !== undefined) {
					throw new TypeError(
						`[workbench] at most one tab may set default: true (found "${defaultTabKey}" and "${entry.metadata.key}")`,
					)
				}
				defaultTabKey = entry.metadata.key
			}
			if (entry.kind === 'content') {
				const descriptor = parseWorkbenchOpenableIdentity({
					kind: 'content',
					owner: candidate.owner.pluginInfo.definitionAddress,
					key: entry.metadata.key,
				})
				if (
					descriptor.kind !== 'content' ||
					!this.content.resolveContent(
						candidate.owner.pluginInfo.definitionAddress,
						descriptor,
						entry.metadata.slots,
					)
				) {
					throw new TypeError(
						`[workbench] no committed Content artifact for Content "${entry.metadata.key}"`,
					)
				}
				continue
			}
			if (entry.kind !== 'view' && entry.kind !== 'attachment') continue
			const descriptor = parseWorkbenchDeclarationIdentity({
				kind: entry.kind,
				owner: candidate.owner.pluginInfo.definitionAddress,
				key: entry.metadata.key,
			})
			if (!this.federatedViewAvailability(candidate, descriptor)) {
				throw new TypeError(
					`[workbench] no committed federation artifact for ${entry.kind} "${entry.metadata.key}"`,
				)
			}
		}

		const publications = new Set<PublishedTarget>()
		for (const publication of this.activeBySlot.values()) {
			if (publication.ownerSlot !== candidate.ownerSlot) publications.add(publication)
		}
		for (const [slot, byContext] of this.publicationsBySlot) {
			if (slot === candidate.ownerSlot) continue
			for (const publication of byContext.values()) publications.add(publication)
		}
		publications.add(candidate)
		const groups = new Map<string, Readonly<{ label: string; icon?: string }>>()
		for (const publication of publications) {
			for (const entry of publication.entries.values()) {
				if (entry.kind === 'attachment') continue
				const placement = entry.metadata.placement
				if (placement.kind !== 'route') continue
				const group = placement.navigation?.group
				if (!group) continue
				const existing = groups.get(group.id)
				if (existing && (existing.label !== group.label || existing.icon !== group.icon)) {
					throw new TypeError(`[workbench] navigation group "${group.id}" has conflicting metadata`)
				}
				groups.set(group.id, Object.freeze({ label: group.label, icon: group.icon }))
			}
		}
	}

	private getGlobalLayout(): WorkbenchLayout {
		const pairs: Array<{ layoutEntry: WorkbenchLayoutEntry; publication: PublishedTarget }> = []
		for (const publication of this.activeBySlot.values()) {
			for (const entry of publication.entries.values()) {
				if (entry.kind === 'attachment') continue
				const placement = entry.metadata.placement
				if (placement.kind === 'panel') continue
				const layoutEntry = this.layoutEntry(publication, entry)
				if (layoutEntry) pairs.push({ layoutEntry, publication })
			}
		}
		pairs.sort((left, right) => compareLayoutEntries(left.layoutEntry, right.layoutEntry))
		const entries = pairs.map(({ layoutEntry }) => layoutEntry)
		const icons = collectLayoutIcons(pairs)
		return Object.freeze({
			profile: PROFILE_VERSION,
			revision: this.revisionValue,
			target: null,
			entries: Object.freeze(entries),
			...(icons === undefined ? {} : { icons }),
		})
	}

	private layoutEntry(
		target: PublishedTarget,
		entry: PublishedView | PublishedAttachmentPlacement | PublishedContent,
	): WorkbenchLayoutEntry | null {
		if (entry.kind === 'content') {
			const descriptor = parseWorkbenchOpenableIdentity({
				kind: 'content',
				owner: target.owner.pluginInfo.definitionAddress,
				key: entry.metadata.key,
			}) as WorkbenchContentIdentity
			const resolved = this.content.resolveContent(
				target.owner.pluginInfo.definitionAddress,
				descriptor,
				entry.metadata.slots,
			)
			if (!resolved) return null
			return Object.freeze({
				descriptor,
				target: this.describeTarget(target.owner.pluginInfo.nodeAddress, target),
				definitionRevisions: Object.freeze({
					target: target.owner.pluginInfo.definitionRevision,
				}),
				placement: entry.metadata.placement,
				contentRef: Object.freeze({
					profile: 1,
					digest: resolved.artifact.digest,
					descriptor,
				}),
			}) satisfies WorkbenchContentLayoutEntry
		}
		if (entry.kind === 'view') {
			const descriptor = parseWorkbenchOpenableIdentity({
				kind: 'view',
				owner: target.owner.pluginInfo.definitionAddress,
				key: entry.metadata.key,
			}) as WorkbenchViewDeclarationIdentity
			const availability = this.federatedViewAvailability(target, descriptor)
			if (!availability) {
				throw new Error(
					`[workbench] committed federation artifact withdrew view "${entry.metadata.key}"`,
				)
			}
			return Object.freeze({
				descriptor,
				target: this.describeTarget(target.owner.pluginInfo.nodeAddress, target),
				renderer: target.owner.pluginInfo.nodeAddress,
				definitionRevisions: Object.freeze({
					target: target.owner.pluginInfo.definitionRevision,
					renderer: target.owner.pluginInfo.definitionRevision,
				}),
				placement: entry.metadata.placement,
				...availability,
			}) satisfies WorkbenchLayoutEntry
		}

		const provider = this.publicationsByContext.get(entry.providerOwner)
		if (!provider || provider !== this.activeBySlot.get(entry.providerSlot)) {
			return null
		}
		const providerIdentity: WorkbenchAttachmentDeclarationIdentity = {
			kind: 'attachment',
			owner: provider.owner.pluginInfo.definitionAddress,
			key: entry.providerKey,
		}
		const descriptor = parseWorkbenchOpenableIdentity({
			kind: 'attachment-placement',
			consumer: target.owner.pluginInfo.definitionAddress,
			key: entry.metadata.key,
			provider: providerIdentity,
		}) as WorkbenchAttachmentPlacementIdentity
		const availability = this.federatedViewAvailability(provider, descriptor.provider)
		if (!availability) {
			throw new Error(
				`[workbench] committed federation artifact withdrew attachment "${descriptor.provider.key}"`,
			)
		}
		return Object.freeze({
			descriptor,
			target: this.describeTarget(target.owner.pluginInfo.nodeAddress, target),
			renderer: provider.owner.pluginInfo.nodeAddress,
			definitionRevisions: Object.freeze({
				target: target.owner.pluginInfo.definitionRevision,
				renderer: provider.owner.pluginInfo.definitionRevision,
			}),
			placement: entry.metadata.placement,
			...availability,
		}) satisfies WorkbenchLayoutEntry
	}

	private federatedViewAvailability(
		publication: PublishedTarget,
		descriptor: WorkbenchDeclarationIdentity,
	): WorkbenchFederatedAvailability | null {
		const federatedViewRef = this.federatedViewRef(publication, descriptor)
		if (federatedViewRef) return Object.freeze({ federatedViewRef })
		const federatedViewUnavailable = this.federatedViewUnavailable(publication)
		return federatedViewUnavailable ? Object.freeze({ federatedViewUnavailable }) : null
	}

	private federatedViewUnavailable(
		publication: PublishedTarget,
	): WorkbenchFederatedViewUnavailable | null {
		if (!this.producerStatus.pendingProducerBuildsEnabled) return null
		const status = this.producerStatus.getStatus(publication.owner.pluginInfo.definitionAddress)
		if (status?.state === 'failed') {
			return Object.freeze({ reason: 'failed' as const, message: status.message })
		}
		if (status?.state === 'building') return Object.freeze({ reason: 'building' as const })
		return null
	}

	private federatedViewRef(
		publication: PublishedTarget,
		descriptor: WorkbenchDeclarationIdentity,
	): WorkbenchFederatedViewRef | null {
		const resolved = this.artifacts.resolveEntry(
			publication.owner.pluginInfo.definitionAddress,
			descriptor,
		)
		if (!resolved) return null
		const { artifact, entry } = resolved
		return Object.freeze({
			profile: artifact.profile,
			producer: artifact.producer,
			buildRevision: artifact.buildRevision,
			manifestUrl: artifact.manifestUrl,
			expose: entry.expose,
			descriptor,
		})
	}

	private resolveOpenCandidate(input: WorkbenchOpenEntryInput): OpenCandidate | null {
		const pluginService = requirePluginService(this.root)
		const slot = pluginService.resolvePluginNode(input.target)
		const target = slot ? this.activeBySlot.get(slot) : undefined
		if (!target) return null
		const metadata = target.entries.get(input.descriptor.key)
		if (!metadata || metadata.kind === 'attachment') return null
		const layoutEntry = this.layoutEntry(target, metadata)
		if (!layoutEntry) return null
		if (!workbenchOpenableIdentityEqual(layoutEntry.descriptor, input.descriptor)) return null
		const params = matchPublishedEntry(target, metadata, input.location)
		if (!params) return null
		if (metadata.kind === 'content') {
			if (layoutEntry.descriptor.kind !== 'content') return null
			const content = this.content.resolveContent(
				target.owner.pluginInfo.definitionAddress,
				layoutEntry.descriptor,
				metadata.metadata.slots,
			)
			if (!content) return null
			return Object.freeze({ target, entry: metadata, layoutEntry, params, content })
		}
		return Object.freeze({ target, entry: metadata, layoutEntry, params })
	}

	private layoutEntries(
		publication: PublishedTarget,
		entries: readonly (PublishedView | PublishedAttachmentPlacement | PublishedContent)[],
	): WorkbenchLayoutEntry[] {
		const layoutEntries: WorkbenchLayoutEntry[] = []
		for (const entry of entries) {
			const layoutEntry = this.layoutEntry(publication, entry)
			if (layoutEntry) layoutEntries.push(layoutEntry)
		}
		layoutEntries.sort(compareLayoutEntries)
		return layoutEntries
	}

	private runFactory(
		factory: (context: any) => RpcTarget | Promise<RpcTarget>,
		context: WorkbenchViewOpenContext | WorkbenchAttachmentOpenContext,
		lease: OpenedEntryLease,
		publisher: string,
	): Promise<RpcTarget> {
		return this.invokeFactory(factory, context, lease, (value) =>
			this.reserveApi(value, publisher, lease),
		)
	}

	private invokeFactory<T>(
		factory: (context: any) => unknown,
		context: WorkbenchViewOpenContext | WorkbenchAttachmentOpenContext,
		lease: OpenedEntryLease,
		prepare: (value: unknown) => T,
	): Promise<T> {
		const pending = Promise.resolve()
			.then(() => {
				lease.signal.throwIfAborted()
				return factory(context)
			})
			.then(prepare)
		return raceAbort(pending, lease.signal)
	}

	private reserveApi(target: unknown, publisher: string, lease: OpenedEntryLease): RpcTarget {
		if (!(target instanceof RpcTarget)) {
			throw new InvalidWorkbenchTargetError(
				`[workbench] ${publisher} factory must return a fresh RpcTarget from the host capnweb module; check its installed version and module resolution`,
			)
		}
		if (this.exportedRoots.has(target)) {
			throw new ReusedWorkbenchTargetError(
				'Workbench factory returned an RpcTarget that was already exported',
			)
		}
		this.exportedRoots.add(target)
		lease.reserve(target)
		return target
	}

	private commitPublication(publication: CoreCommitPublication): void {
		let changed = false
		for (const stoppedOwner of publication.stopped) {
			const slot = stoppedOwner.pluginInfo.nodeSlot
			const previous = this.activeBySlot.get(slot)
			if (previous?.owner === stoppedOwner) {
				this.activeBySlot.delete(slot)
				changed = true
			}
		}
		for (const startedOwner of publication.started) {
			const slot = startedOwner.pluginInfo.nodeSlot
			const next = this.publicationsByContext.get(startedOwner)
			const previous = this.activeBySlot.get(slot)
			if (previous === next) continue
			if (next) this.activeBySlot.set(slot, next)
			else this.activeBySlot.delete(slot)
			changed = true
		}
		if (changed) this.bump('publication')
	}

	private withdraw(publication: PublishedTarget): void {
		if (this.publicationsByContext.get(publication.owner) !== publication) return
		this.publicationsByContext.delete(publication.owner)
		publication.lifetime.abort(new Error('Workbench publication withdrawn'))
		const byContext = this.publicationsBySlot.get(publication.ownerSlot)
		byContext?.delete(publication.owner)
		if (byContext && byContext.size === 0) {
			this.publicationsBySlot.delete(publication.ownerSlot)
		}
		if (this.activeBySlot.get(publication.ownerSlot) === publication) {
			this.activeBySlot.delete(publication.ownerSlot)
			this.bump('publication')
		}
	}

	private describeTarget(
		address: PluginNodeAddress,
		publication: PublishedTarget | undefined,
	): WorkbenchLayoutTarget {
		return Object.freeze({
			node: address,
			displayName: publication?.owner.pluginInfo.displayName ?? address.definition.exportName,
		})
	}

	private bump(cause: WorkbenchRegistryRevisionCause): void {
		this.revisionValue += 1
		if (cause === 'publication') this.structuralRevisionValue = this.revisionValue
		for (const listener of this.listeners) listener(this.revisionValue, cause)
	}
}

export class OpenedEntryLease {
	private readonly controller = new AbortController()
	private readonly ownerLeases: Array<{ signal: AbortSignal; dispose(): void }> = []
	private readonly reserved = new Set<RpcTarget>()
	private readonly roots = new Map<RpcTarget, (() => void) | undefined>()
	private active = true

	readonly signal: AbortSignal

	constructor(
		private readonly opened: Set<OpenedEntryLease>,
		sessionSignal: AbortSignal,
	) {
		this.signal = AbortSignal.any([sessionSignal, this.controller.signal])
		this.signal.addEventListener('abort', () => this.close(), { once: true })
	}

	adoptOwner(lease: { signal: AbortSignal; dispose(): void }): void {
		if (!this.active) {
			lease.dispose()
			return
		}
		this.ownerLeases.push(lease)
		if (lease.signal.aborted) this.abort(lease.signal.reason)
		else {
			lease.signal.addEventListener('abort', () => this.abort(lease.signal.reason), {
				once: true,
			})
		}
	}

	reserve(target: RpcTarget): void {
		if (!this.active) {
			disposeTarget(target)
			throw this.signal.reason ?? new Error('Workbench entry was closed')
		}
		this.reserved.add(target)
	}

	activate(targets: readonly RpcTarget[]): void {
		if (!this.active || this.signal.aborted) throw this.signal.reason
		for (const target of targets) {
			if (!this.reserved.has(target)) {
				throw new Error('Workbench root activation lost its reservation')
			}
			this.installRootDisposer(target)
			this.reserved.delete(target)
		}
	}

	abort(reason: unknown): void {
		if (!this.controller.signal.aborted) this.controller.abort(reason)
	}

	close(): void {
		if (!this.active) return
		this.active = false
		if (!this.controller.signal.aborted) {
			this.controller.abort(new Error('Workbench entry closed'))
		}
		for (const target of this.reserved) disposeTarget(target)
		this.reserved.clear()
		for (const [target, dispose] of this.roots) {
			this.roots.delete(target)
			invokeDisposer(dispose)
		}
		for (const owner of this.ownerLeases.splice(0).toReversed()) owner.dispose()
		this.opened.delete(this)
	}

	private installRootDisposer(target: RpcTarget): void {
		const own = Object.getOwnPropertyDescriptor(target, Symbol.dispose)
		if (own && !own.configurable) {
			throw new TypeError('Workbench root has a non-configurable own disposer')
		}
		const inherited = (target as RpcTarget & Partial<Disposable>)[Symbol.dispose]
		const original = typeof inherited === 'function' ? inherited.bind(target) : undefined
		this.roots.set(target, original)
		Object.defineProperty(target, Symbol.dispose, {
			configurable: false,
			enumerable: false,
			value: () => this.releaseRoot(target),
			writable: false,
		})
	}

	private releaseRoot(target: RpcTarget): void {
		if (!this.roots.has(target)) return
		const dispose = this.roots.get(target)
		this.roots.delete(target)
		try {
			invokeDisposer(dispose)
		} finally {
			this.close()
		}
	}
}

function requirePluginContext(ctx: Context): PluginContext {
	if (!('pluginInfo' in ctx)) {
		throw new TypeError('[workbench] publication requires a Plugin generation Context')
	}
	return ctx as PluginContext
}

function requireFactory(
	value: unknown,
	label: string,
): (context: any) => RpcTarget | Promise<RpcTarget> {
	if (typeof value !== 'function') throw new TypeError(`[workbench] ${label} must be a factory`)
	return value as (context: any) => RpcTarget | Promise<RpcTarget>
}

function requireContentFactory(value: unknown, label: string): WorkbenchContentFactory<any> {
	if (typeof value !== 'function') throw new TypeError(`[workbench] ${label} must be a factory`)
	return value as WorkbenchContentFactory<any>
}

function readPlainRecord(value: unknown, label: string): Record<string, any> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError(`[workbench] ${label} must be a plain record`)
	}
	const prototype = Object.getPrototypeOf(value)
	if (prototype !== Object.prototype && prototype !== null) {
		throw new TypeError(`[workbench] ${label} must be a plain record`)
	}
	return value as Record<string, any>
}

function describeAttachment(
	entry: Extract<WorkbenchDescriptorMetadata, { kind: 'attachment' }>,
): string {
	const url = new URL(entry.moduleUrl)
	return `Attachment "${entry.key}" from ${url.protocol}//${url.host}${url.pathname} (renderer ${entry.renderer})`
}

function entryLinkLocation(
	placement: WorkbenchPlacement,
	params: Readonly<Record<string, string>> | undefined,
): string | undefined {
	if (placement.kind === 'panel')
		throw new TypeError('[workbench] panels cannot be linked as documents')
	if (placement.kind === 'tab') {
		if (params !== undefined)
			throw new TypeError('[workbench] tab links do not take route parameters')
		return undefined
	}
	const values = params === undefined ? {} : readPlainRecord(params, 'link parameters')
	const remaining = new Set(Object.keys(values))
	const segments = placement.path.split('/')
	const parameterized = placement.path.includes('/:')
	for (let index = 1; index < segments.length; index++) {
		const segment = segments[index]!
		if (!segment.startsWith(':')) continue
		const key = segment.slice(1)
		if (!remaining.delete(key))
			throw new TypeError(`[workbench] link for ${placement.path} requires parameter "${key}"`)
		const value: unknown = values[key]
		if (!isWorkbenchRouteParameter(value))
			throw new TypeError(
				`[workbench] invalid value for route parameter "${key}" in ${placement.path}`,
			)
		segments[index] = encodeURIComponent(value)
	}
	if (remaining.size > 0)
		throw new TypeError(
			`[workbench] link for ${placement.path} has unexpected parameter "${remaining.values().next().value}"`,
		)
	return parameterized ? segments.join('/') : undefined
}

function compilePublishedRoutes(
	owner: PluginNodeAddress,
	entries: ReadonlyMap<string, PublishedEntry>,
): PublishedTarget['routes'] {
	const routes: { key: string; compiled: CompiledWorkbenchRoute }[] = []
	for (const [key, entry] of entries) {
		if (entry.kind === 'attachment' || entry.metadata.placement.kind !== 'route') continue
		const compiled = compileWorkbenchRoute(entry.metadata.placement.path)
		const parameterized = compiled.staticSegments < compiled.segments.length
		const conflict = routes.find(({ compiled: other }) =>
			parameterized
				? other.staticSegments < other.segments.length && workbenchRoutesOverlap(other, compiled)
				: other.path === compiled.path,
		)
		if (conflict) {
			const reason = parameterized ? 'ambiguous parameterized routes' : 'duplicate exact route'
			throw new TypeError(
				`[workbench] ${reason} on ${formatPluginNodeReference(owner)}: ${conflict.key} (${conflict.compiled.path}) and ${key} (${compiled.path})`,
			)
		}
		routes.push({ key, compiled })
	}
	// A concrete declaration takes precedence over a parameter in the same slot.
	return routes.sort((left, right) => right.compiled.staticSegments - left.compiled.staticSegments)
}

function matchPublishedEntry(
	target: PublishedTarget,
	entry: Exclude<PublishedEntry, PublishedAttachment>,
	location: string | undefined,
): Readonly<Record<string, string>> | null {
	if (entry.metadata.placement.kind !== 'route')
		return location === undefined ? Object.freeze({}) : null
	if (location === undefined) return null
	for (const { compiled, key } of target.routes) {
		const params = matchWorkbenchRoute(compiled, location)
		if (params) return key === entry.metadata.key ? params : null
	}
	return null
}

function compareLayoutEntries(left: WorkbenchLayoutEntry, right: WorkbenchLayoutEntry): number {
	const leftDefault = left.placement.kind === 'tab' && left.placement.default ? 0 : 1
	const rightDefault = right.placement.kind === 'tab' && right.placement.default ? 0 : 1
	return (
		left.placement.kind.localeCompare(right.placement.kind) ||
		leftDefault - rightDefault ||
		left.placement.order - right.placement.order ||
		pluginNodeIndexKey(left.target.node).localeCompare(pluginNodeIndexKey(right.target.node)) ||
		left.descriptor.key.localeCompare(right.descriptor.key)
	)
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index])
}

function failure(
	code: WorkbenchOpenEntryFailureCode,
	diagnosticId?: string,
): WorkbenchInternalOpenEntryResult {
	return Object.freeze({ ok: false, code, ...(diagnosticId ? { diagnosticId } : {}) })
}

function isOwnerClosed(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.message.includes('owner stopped') || error.message.includes('View closed'))
	)
}

function disposeTarget(target: RpcTarget): void {
	const dispose = (target as RpcTarget & Partial<Disposable>)[Symbol.dispose]
	if (typeof dispose === 'function') invokeDisposer(dispose.bind(target))
}

function raceAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason)
	let onAbort: (() => void) | undefined
	const aborted = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(signal.reason)
		signal.addEventListener('abort', onAbort, { once: true })
	})
	return Promise.race([pending, aborted]).finally(() => {
		if (onAbort) signal.removeEventListener('abort', onAbort)
	})
}

function invokeDisposer(dispose: (() => void) | undefined): void {
	if (!dispose) return
	try {
		dispose()
	} catch {
		// Cleanup remains idempotent even when a Plugin disposer is faulty.
	}
}

function collectLayoutIcons(
	pairs: readonly { layoutEntry: WorkbenchLayoutEntry; publication: PublishedTarget }[],
): WorkbenchIconGlyphMap | undefined {
	const icons: Record<string, WorkbenchIconGlyph> = {}
	let count = 0
	for (const { layoutEntry, publication } of pairs) {
		const lowered = publication.icons
		if (!lowered) continue
		for (const name of collectPlacementIcons(layoutEntry.placement)) {
			if (Object.hasOwn(icons, name)) continue
			const glyph = Object.hasOwn(lowered, name) ? lowered[name] : undefined
			if (!glyph) continue
			Object.defineProperty(icons, name, {
				value: glyph,
				enumerable: true,
				configurable: false,
				writable: false,
			})
			count += 1
		}
	}
	return count > 0 ? Object.freeze(icons) : undefined
}
