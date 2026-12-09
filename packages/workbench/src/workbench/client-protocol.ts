import type { PluginNodeAddress } from '@pluxel/core'
import type {
	WorkbenchDeclarationIdentity,
	WorkbenchOpenableIdentity,
	WorkbenchContentIdentity,
} from '@pluxel/core/federation'
import type { WorkbenchContentPlan } from '@pluxel/core/internal'
import type { RpcTarget } from 'capnweb'
import type { RuntimeJsonObject } from '@pluxel/services/management/protocol'
import type { FieldNode } from 'valibot-form'
import type { WorkbenchPlacement } from './definition.ts'
import type { WorkbenchPortableValue } from './portable-value.ts'

export type WorkbenchFederatedViewRef = Readonly<{
	profile: 1
	producer: string
	buildRevision: string
	manifestUrl: string
	expose: `./views/${string}`
	descriptor: WorkbenchDeclarationIdentity
}>

export type WorkbenchFederatedViewUnavailable =
	| Readonly<{ reason: 'building'; message?: string }>
	| Readonly<{ reason: 'failed'; message: string }>

export type WorkbenchLayoutTarget = Readonly<{
	node: PluginNodeAddress
	displayName: string
}>

type WorkbenchFederatedLayoutEntryBase = Readonly<{
	descriptor: Exclude<WorkbenchOpenableIdentity, WorkbenchContentIdentity>
	target: WorkbenchLayoutTarget
	renderer: PluginNodeAddress
	definitionRevisions: Readonly<{
		target: number
		renderer: number
	}>
	placement: WorkbenchPlacement
}>

export type WorkbenchReadyFederatedLayoutEntry = WorkbenchFederatedLayoutEntryBase &
	Readonly<{
		federatedViewRef: WorkbenchFederatedViewRef
		federatedViewUnavailable?: never
	}>

export type WorkbenchUnavailableFederatedLayoutEntry = WorkbenchFederatedLayoutEntryBase &
	Readonly<{
		federatedViewUnavailable: WorkbenchFederatedViewUnavailable
		federatedViewRef?: never
	}>

export type WorkbenchFederatedLayoutEntry =
	| WorkbenchReadyFederatedLayoutEntry
	| WorkbenchUnavailableFederatedLayoutEntry

export type WorkbenchContentRef = Readonly<{
	profile: 1
	digest: string
	descriptor: WorkbenchContentIdentity
}>

export type WorkbenchContentLayoutEntry = Readonly<{
	descriptor: WorkbenchContentIdentity
	target: WorkbenchLayoutTarget
	definitionRevisions: Readonly<{
		target: number
	}>
	placement: WorkbenchPlacement
	contentRef: WorkbenchContentRef
}>

export type WorkbenchLayoutEntry = WorkbenchFederatedLayoutEntry | WorkbenchContentLayoutEntry

/** A portable address for a declared tab or route on an exact Plugin node. A parameter route needs a concrete location. */
export type WorkbenchEntryLink = Readonly<{
	target: PluginNodeAddress
	entryKey: string
	location?: string
}>

export type WorkbenchLayout = Readonly<{
	profile: 1
	revision: number
	target: WorkbenchLayoutTarget | null
	entries: readonly WorkbenchLayoutEntry[]
	initialShortcuts?: readonly WorkbenchEntryLink[]
}>

export type WorkbenchLayoutInput = Readonly<{
	target: PluginNodeAddress | null
}>

export type WorkbenchOpenEntryInput = Readonly<{
	layoutRevision: number
	target: PluginNodeAddress
	descriptor: WorkbenchOpenableIdentity
	location?: string
}>

export type WorkbenchOpenEntryFailureCode =
	| 'layout_changed'
	| 'target_unavailable'
	| 'factory_failed'
	| 'invalid_target'
	| 'reused_target'
	| 'factory_timeout'
	| 'quota_exceeded'

/** @internal View-scoped state transport. The attach call settles when its lease closes. */
export type WorkbenchInternalStoreObserver = (
	revision: number,
	value: WorkbenchPortableValue,
) => void

/** @internal */
export interface WorkbenchInternalStoreBridge extends RpcTarget {
	attach(observer: WorkbenchInternalStoreObserver): Promise<void>
}

/** @internal */
type WorkbenchInternalOpenedStore = Readonly<{
	initial: WorkbenchPortableValue
	revision: 0
	bridge: WorkbenchInternalStoreBridge
}>

/** @internal A View always exposes at least one lease root. */
export type WorkbenchOpenedViewRoots =
	| Readonly<{ api: RpcTarget; state?: WorkbenchInternalOpenedStore }>
	| Readonly<{ api?: never; state: WorkbenchInternalOpenedStore }>

export type WorkbenchOpenedLocalView = Readonly<{
	kind: 'local'
	api?: RpcTarget
	params: Readonly<Record<string, string>>
	federatedViewRef: WorkbenchFederatedViewRef
}>

export type WorkbenchOpenedAttachment = Readonly<{
	kind: 'attachment'
	provider: RpcTarget
	params: Readonly<Record<string, string>>
	federatedViewRef: WorkbenchFederatedViewRef
	consumer?: RpcTarget
}>

export type WorkbenchContentDataPresentation = Readonly<{
	kind: 'data'
	key: string
	display: 'inline' | 'block'
	field: FieldNode
}>

export type WorkbenchContentActionPresentation = Readonly<{
	kind: 'action'
	key: string
	label: string
	confirm?: string
}> &
	(
		| Readonly<{ input: 'none'; fields?: never }>
		| Readonly<{
				input: 'dialog' | 'embedded'
				fields: readonly FieldNode[]
		  }>
	)

export type WorkbenchContentPresentation = Readonly<{
	slots: readonly (WorkbenchContentDataPresentation | WorkbenchContentActionPresentation)[]
}>

export type WorkbenchContentValidationIssue = Readonly<{
	path: readonly (string | number)[]
	message: string
}>

export type WorkbenchContentDataOutcome =
	| Readonly<{ sequence: number; ok: true; data: RuntimeJsonObject }>
	| Readonly<{ sequence: number; ok: false; code: 'load_failed' }>

export type WorkbenchContentLoadOutcome =
	| WorkbenchContentDataOutcome
	| Readonly<{ ok: false; code: 'busy' }>

export type WorkbenchContentActionOutcome =
	| Readonly<{ ok: true; message?: string }>
	| Readonly<{ ok: false; code: 'rejected'; message: string }>
	| Readonly<{
			ok: false
			code: 'validation_failed'
			issues: readonly WorkbenchContentValidationIssue[]
	  }>
	| Readonly<{
			ok: false
			code: 'busy' | 'unknown_action' | 'invalid_input' | 'action_failed'
	  }>

export type WorkbenchContentRunOutcome = Readonly<{
	action: WorkbenchContentActionOutcome
	data: WorkbenchContentDataOutcome | null
}>

export type WorkbenchContentObserver = (
	outcome: WorkbenchContentDataOutcome,
) => void | Promise<void>

export interface WorkbenchContentRoot extends RpcTarget {
	subscribeDto(observer: WorkbenchContentObserver): Promise<WorkbenchContentDataOutcome>
	loadDto(): Promise<WorkbenchContentLoadOutcome>
	runDto(actionKey: string, rawInput?: unknown): Promise<WorkbenchContentRunOutcome>
}

type WorkbenchOpenedContentBase = Readonly<{
	kind: 'content'
	params: Readonly<Record<string, string>>
	contentRef: WorkbenchContentRef
	plan: WorkbenchContentPlan
}>

export type WorkbenchOpenedStaticContent = WorkbenchOpenedContentBase & Readonly<{ mode: 'static' }>

export type WorkbenchOpenedInteractiveContent = WorkbenchOpenedContentBase &
	Readonly<{
		mode: 'interactive'
		presentation: WorkbenchContentPresentation
		root: WorkbenchContentRoot
	}>

export type WorkbenchOpenedContent =
	| WorkbenchOpenedStaticContent
	| WorkbenchOpenedInteractiveContent

export type WorkbenchOpenedEntry =
	| WorkbenchOpenedLocalView
	| WorkbenchOpenedAttachment
	| WorkbenchOpenedContent

type OpenEntryResult<Entry> =
	| Readonly<{ ok: true; value: Entry }>
	| Readonly<{ ok: false; code: WorkbenchOpenEntryFailureCode; diagnosticId?: string }>

export type WorkbenchOpenEntryResult = OpenEntryResult<WorkbenchOpenedEntry>

/** @internal */
export type WorkbenchInternalOpenEntryResult = OpenEntryResult<
	| (WorkbenchOpenedLocalView & WorkbenchOpenedViewRoots)
	| WorkbenchOpenedAttachment
	| WorkbenchOpenedContent
>

export interface WorkbenchSessionApi extends RpcTarget {
	layoutDto(input: WorkbenchLayoutInput): WorkbenchLayout
	openEntry(input: WorkbenchOpenEntryInput): Promise<WorkbenchOpenEntryResult>
}

/** @internal */
export interface WorkbenchInternalSessionApi extends WorkbenchSessionApi {
	openEntry(input: WorkbenchOpenEntryInput): Promise<WorkbenchInternalOpenEntryResult>
}
