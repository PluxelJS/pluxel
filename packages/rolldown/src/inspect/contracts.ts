import type { PluginDefaultNodeAddress, PluginDefinitionAddress } from '@pluxel/core'
import type { WorkbenchPlacement } from '@pluxel/workbench/internal/transport'

export type InspectionErrorCode =
	| 'invalid_input'
	| 'project_not_found'
	| 'package_not_found'
	| 'ambiguous_package'
	| 'plugin_not_found'
	| 'part_not_found'
	| 'source_changed'
	| 'cursor_stale'
	| 'aborted'
	| 'analysis_unavailable'

/** Absolute file, one-based UTF-16 positions; end is exclusive. */
export interface InspectionSourceLocation {
	readonly file: string
	readonly start: Readonly<{ line: number; column: number }>
	readonly end: Readonly<{ line: number; column: number }>
}

export interface InspectionDiagnostic {
	readonly code: string
	readonly message: string
	readonly file?: string
	/** Expression to read next, when a source location is available. */
	readonly location?: InspectionSourceLocation
}

/** Complete describes the declared query scope, not arbitrary runtime behavior. */
export type InspectionSection<T> =
	| Readonly<{ status: 'complete'; value: T }>
	| Readonly<{ status: 'partial'; value: T; gaps: readonly InspectionDiagnostic[] }>
	| Readonly<{ status: 'unavailable'; reason: InspectionDiagnostic }>

/** A detached read result. Revision identifies observed inputs, not a filesystem or Host transaction. */
export interface Inspection<T> {
	readonly root: string
	readonly revision: string
	readonly data: T
	/** Physical paths belong to the process performing this query. No runtime version is inferred. */
	readonly source: Readonly<{
		content: 'current-disk'
		environment: 'query-process'
		runtimeMatch: 'unverified'
	}>
}

export interface InspectionQueryOptions {
	/** Observation root; relative paths resolve against cwd at invocation. */
	readonly root: string
	readonly signal?: AbortSignal
}

export interface InspectionScript {
	readonly name: string
	/** The package's declared script text; this API does not execute it. */
	readonly command: string
	readonly cwd: string
	readonly manifest: string
}

export type InspectionPluginSummary = Readonly<{
	definition: PluginDefinitionAddress
	reference: string
	exportName: string
	className: string
	declaration: InspectionSourceLocation
	/** Resolved disk scope that produced this definition. Pass the whole row to inspectPlugin to reuse it. */
	context: Readonly<{
		/** Absolute observation root. Also the built-in app source root when no application was selected. */
		root: string
		/** Explicit application, with physical root, entry and any additional source-space roots. */
		application?: Required<InspectionApplicationSelection>
	}>
}> &
	(
		| Readonly<{ kind: 'plugin'; nodeAddress: PluginDefaultNodeAddress }>
		| Readonly<{ kind: 'abstract'; nodeAddress: null }>
	)

export interface InspectionFindPluginsOptions {
	/** Base for package and directory targets. Defaults to cwd and supplies the default app source root. */
	readonly root?: string
	readonly application?: InspectionApplicationSelection
	readonly signal?: AbortSignal
}

export interface InspectionPart {
	readonly partPath: readonly string[]
	readonly className: string
	readonly declaration: InspectionSourceLocation
	readonly mount: InspectionSourceLocation
	readonly requires: readonly PluginDefinitionAddress[]
	readonly optional: readonly PluginDefinitionAddress[]
	readonly attachments: readonly Readonly<{
		definition: PluginDefinitionAddress
		declaration: InspectionSourceLocation
	}>[]
}

export interface InspectionConfigDeclaration {
	readonly partPath: readonly string[]
	readonly configPath: readonly string[]
	readonly fieldName: string
	readonly declaration: InspectionSourceLocation
	readonly schema: Readonly<{
		expression: string
		usage: InspectionSourceLocation
		/** Inline expressions use their usage location; unresolved references return null. Never a live schema object. */
		declaration: InspectionSourceLocation | null
		symbol: string | null
	}>
}

export interface InspectionDependencyOrigin {
	readonly partPath: readonly string[]
	readonly declaration: InspectionSourceLocation
	readonly requires: readonly PluginDefinitionAddress[]
	readonly optional: readonly PluginDefinitionAddress[]
	readonly attachments: readonly Readonly<{
		definition: PluginDefinitionAddress
		declaration: InspectionSourceLocation
	}>[]
}

export interface InspectionApplicationSelection {
	/** Required application root; relative paths resolve against the project root. */
	readonly root: string
	/** Source application entry, relative to the application root. Never evaluated. */
	readonly entry: string
	/** Additional compiler source mappings. Omitted means only the built-in app mapping. */
	readonly sourceSpaces?: readonly Readonly<{ name: string; root: string }>[]
}

export type InspectionConfigBinding = Readonly<{
	/** Omitted for the default node; a literal fork target never inherits default-node bindings. */
	forkId?: string
	/** Declared schema input path; [] means the entire config input. */
	configPath: readonly string[]
	declaration: InspectionSourceLocation
	schema: InspectionConfigDeclaration['schema']
	source:
		| Readonly<{ kind: 'env'; name: string; usage: InspectionSourceLocation }>
		| Readonly<{ kind: 'file'; path: string; usage: InspectionSourceLocation }>
}>

export type InspectionInputs = Readonly<{
	application: Readonly<{
		root: string
		entry: string
		sourceSpaces: readonly Readonly<{ name: string; root: string }>[]
	}>
	/** The selected Plugin's default-node config expression when declared. */
	config: InspectionSourceLocation | null
	/** Whole owning Plugin's config bindings, unaffected by partPath; excludes Vault. */
	bindings: readonly InspectionConfigBinding[]
}>

export type InspectionWorkbenchEntry = Readonly<{
	key: string
	/** Workbench builder or .place() call that created the published entry. */
	declaration: InspectionSourceLocation
}> &
	(
		| Readonly<{ kind: 'view' | 'content' | 'attachment-placement'; placement: WorkbenchPlacement }>
		| Readonly<{ kind: 'attachment'; consumerApi: 'none' | 'required' | 'unknown' }>
	)

export interface InspectionWorkbenchPublication {
	readonly exportName: string
	/** The final workbench.define(...) expression, including application-local definitions. */
	readonly declaration: InspectionSourceLocation
	/** Verified named value exports of this definition through the owning package's source entries. */
	readonly imports: readonly Readonly<{ module: string; exportName: string }>[]
	readonly entries: readonly InspectionWorkbenchEntry[]
}

export interface InspectionSectionData {
	/** The owning Plugin's publication, independent of a selected Part subtree. */
	workbench: Readonly<{ publication: InspectionWorkbenchPublication | null }>
	inputs: InspectionInputs
	parts: Readonly<{ occurrences: readonly InspectionPart[] }>
	config: Readonly<{ declarations: readonly InspectionConfigDeclaration[] }>
	dependencies: Readonly<{
		/** Entire owning Plugin; required wins when a provider is also requested optionally. */
		requires: readonly PluginDefinitionAddress[]
		optional: readonly PluginDefinitionAddress[]
		attachments: readonly PluginDefinitionAddress[]
		provides: PluginDefinitionAddress | null
		/** Only origins within the selected Part subtree, or all origins when no subtree was selected. */
		origins: readonly InspectionDependencyOrigin[]
	}>
	checks: Readonly<{ scripts: readonly InspectionScript[] }>
}

export type InspectionPluginSection = keyof InspectionSectionData

export type InspectionPluginReport<S extends readonly InspectionPluginSection[]> = Readonly<{
	summary: InspectionPluginSummary
	sections: number extends S['length']
		? { readonly [K in S[number]]?: InspectionSection<InspectionSectionData[K]> }
		: { readonly [K in S[number]]: InspectionSection<InspectionSectionData[K]> }
}>

export interface InspectionPluginOptions {
	/** Defaults to a discovered row's observation root, or cwd when inspecting an address. */
	readonly root?: string
	/** Selects the application used for resolution and bindings. Defaults to the discovered row's application. */
	readonly application?: InspectionApplicationSelection
	readonly signal?: AbortSignal
	readonly partPath?: readonly string[]
}

export class InspectionError extends Error {
	override readonly name = 'InspectionError'
	readonly context: Readonly<Record<string, string>>
	constructor(
		readonly code: InspectionErrorCode,
		message: string,
		options: { cause?: unknown; context?: Readonly<Record<string, string>> } = {},
	) {
		super(message, { cause: options.cause })
		this.context = Object.freeze({ ...options.context })
	}
}

export interface InspectionPage<T> {
	readonly items: readonly T[]
	/** Null means this is the last page; a changed query/result invalidates a cursor. */
	readonly nextCursor: string | null
}

export interface InspectionPageOptions extends InspectionQueryOptions {
	/** Default 50, maximum 200. */
	readonly limit?: number
	readonly cursor?: string
}

/** Select an application source graph, or package exports in the observation workspace. */
export interface InspectionDiscoveryOptions extends InspectionPageOptions {
	readonly application?: InspectionApplicationSelection
	/** Exact npm packages to inspect together. An empty list selects none. */
	readonly packages?: readonly string[]
}

export interface InspectionPackage {
	readonly name: string | null
	readonly root: string
	readonly manifest: string
	readonly version: string | null
}

export interface InspectionProjectOverview {
	readonly packages: InspectionPage<InspectionPackage>
	readonly scripts: readonly InspectionScript[]
}

export interface InspectionFileOwner {
	readonly definition: PluginDefinitionAddress
	readonly reference: string
	readonly relations: readonly Readonly<{
		kind: 'declaration' | 'part' | 'config-schema'
		partPath: readonly string[]
		source: InspectionSourceLocation
	}>[]
}

export interface InspectionFileReport extends InspectionPage<InspectionFileOwner> {
	readonly file: string
	/** Declaration ownership within the explicit query scope, not arbitrary import impact. */
	readonly scope:
		| 'workspace-plugin-declarations'
		| 'package-plugin-declarations'
		| 'application-source-graph'
}

export interface ResolveImportRequest {
	/** Module specifier such as '@scope/pkg/subpath', './engine', or '#i18n'. */
	readonly specifier: string
	/** Optional exported symbol name to trace (e.g. 'createEngine' or 'default'). */
	readonly symbol?: string
}

export interface ResolveImportsOptions {
	/** Observation root used when `from` is omitted or relative. Defaults to cwd. */
	readonly root?: string
	/** Importing file path (absolute or relative to `root`) for strict relative, #import, and node_modules resolution. */
	readonly from?: string
	/** Include the static export table of each resolved module. @defaultValue false */
	readonly includeExports?: boolean
	/** Custom export condition names. Defaults to Pluxel author-source conditions. */
	readonly conditions?: readonly string[]
	readonly signal?: AbortSignal
}

export type ResolvedSymbolKind =
	| 'function'
	| 'class'
	| 'variable'
	| 'type'
	| 'interface'
	| 'enum'
	| 'namespace'
	| 'default'
	| 're-export'

export interface ResolvedExportEntry {
	readonly name: string
	readonly isType: boolean
	readonly kind: ResolvedSymbolKind
	readonly location: InspectionSourceLocation
	/** Module specifier when re-exported from another module that was not followed further. */
	readonly source?: string
}

export type ResolvedSymbolResult =
	| Readonly<{
			status: 'found'
			name: string
			kind: ResolvedSymbolKind
			isType: boolean
			declaration: InspectionSourceLocation
			/** Intermediate files traversed across static re-export chains (empty for direct declarations). */
			via: readonly string[]
	  }>
	| Readonly<{
			status: 'not-found'
			name: string
			reason: string
			gaps: readonly InspectionDiagnostic[]
	  }>

export type ResolvedImportResult =
	| Readonly<{
			status: 'resolved'
			request: ResolveImportRequest
			from: string
			file: string
			packageName: string | null
			packageRoot: string | null
			symbol?: ResolvedSymbolResult
			exports?: Readonly<{
				status: 'complete' | 'partial'
				entries: readonly ResolvedExportEntry[]
				gaps: readonly InspectionDiagnostic[]
			}>
	  }>
	| Readonly<{
			status: 'not-found'
			request: ResolveImportRequest
			from: string
			reason: string
	  }>

export interface ListWorkspacePackagesOptions {
	/** Workspace root. Defaults to cwd. */
	readonly root?: string
	/** Case-insensitive substring filter matching package name or relative directory. */
	readonly filter?: string
	/** Limit results to packages declaring at least one Pluxel plugin source entry. @defaultValue false */
	readonly pluginsOnly?: boolean
	readonly signal?: AbortSignal
}

export interface WorkspacePackageSummary {
	readonly name: string | null
	readonly root: string
	readonly relativeRoot: string
	readonly manifest: string
	readonly version: string | null
	readonly private: boolean
	readonly isPlugin: boolean
	/** Export subpath keys declared in package.json (e.g. ['.', './cards']). */
	readonly exports: readonly string[]
}
