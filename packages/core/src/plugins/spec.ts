import type { StandardSchemaV1 } from '@standard-schema/spec'
import type {
	ConfigAtomicObject,
	ConfigSchemaError,
	ConfigSchemaGuard,
	HostConfigSecret,
	HostInputMode,
	IsAny,
	IsSecretInput,
	IsUnknown,
	SecretInput,
} from '../services/config/secret'
import type { ConfigValidationErrors } from '../services/config/types'
import type { CONFIG_HANDLE_SCHEMA, PLUXEL_SPEC } from './composition/symbols'
import type { PluginPartClass } from './runtime/part-definition'

export type PluginPartSpecDeclaration = Readonly<{
	readonly forkable?: never
	readonly config?: StandardSchemaV1
	readonly parts?: Readonly<Record<string, PluginPartClass>>
}>

export type PluginSpecDeclaration = Readonly<{
	readonly forkable?: true
	readonly config?: StandardSchemaV1
	readonly parts?: Readonly<Record<string, PluginPartClass>>
}>

type HasRequiredKey<T, K extends PropertyKey> = K extends keyof T
	? {} extends Pick<T, K>
		? false
		: true
	: false

type HasOptionalKey<T, K extends PropertyKey> = K extends keyof T
	? {} extends Pick<T, K>
		? true
		: false
	: false

type ConfigKeys<T> = T extends unknown ? Extract<keyof T, string | number> : never

/** Whether a class constructor carries an erased optional `[PLUXEL_SPEC]?` (e.g. `PluginConstructor`). */
export type IsErasedPluginConstructor<P> =
	IsAny<P> extends true
		? true
		: typeof PLUXEL_SPEC extends keyof P
			? {} extends Pick<P, typeof PLUXEL_SPEC>
				? true
				: false
			: false

/** Whether a concrete Plugin constructor statically declares `forkable: true` (or `boolean` when erased). */
export type IsForkablePlugin<P> =
	IsErasedPluginConstructor<P> extends true
		? boolean
		: typeof PLUXEL_SPEC extends keyof P
			? HasRequiredKey<P[typeof PLUXEL_SPEC], 'forkable'> extends true
				? P[typeof PLUXEL_SPEC] extends { readonly forkable: true }
					? true
					: false
				: false
			: false

type SpecOwnConfigSchema<Spec> =
	HasRequiredKey<Spec, 'config'> extends true
		? Spec extends { readonly config: infer S extends StandardSchemaV1 }
			? S
			: never
		: never

type SpecPartsMap<Spec> =
	HasRequiredKey<Spec, 'parts'> extends true
		? Spec extends { readonly parts: infer Parts extends Readonly<Record<string, PluginPartClass>> }
			? Parts
			: never
		: never

type CombineConfig<Own, Parts> = [Own] extends [never]
	? Parts
	: [Parts] extends [never]
		? Own
		: Own & Parts

type NonEmptyRecord<T> = [keyof T] extends [never] ? never : T

type PartsConfigInput<
	Parts extends Readonly<Record<string, PluginPartClass>>,
	Depth extends 0[] = [],
> = Depth['length'] extends 6
	? Record<string, unknown>
	: NonEmptyRecord<{
			readonly [
				K in keyof Parts as [SpecConfigInput<Parts[K], [...Depth, 0]>] extends [never] ? never : K
			]?: SpecConfigInput<Parts[K], [...Depth, 0]>
		}>

type PartsConfigOutput<
	Parts extends Readonly<Record<string, PluginPartClass>>,
	Depth extends 0[] = [],
> = Depth['length'] extends 6
	? Record<string, unknown>
	: NonEmptyRecord<{
			readonly [
				K in keyof Parts as [SpecConfigOutput<Parts[K], [...Depth, 0]>] extends [never] ? never : K
			]: SpecConfigOutput<Parts[K], [...Depth, 0]>
		}>

type SpecConfigInput<C, Depth extends 0[] = []> =
	IsErasedPluginConstructor<C> extends true
		? Record<string, unknown>
		: typeof PLUXEL_SPEC extends keyof C
			? HasOptionalKey<C[typeof PLUXEL_SPEC], 'config'> extends true
				? Record<string, unknown>
				: CombineConfig<
						[SpecOwnConfigSchema<C[typeof PLUXEL_SPEC]>] extends [never]
							? never
							: StandardSchemaV1.InferInput<SpecOwnConfigSchema<C[typeof PLUXEL_SPEC]>>,
						[SpecPartsMap<C[typeof PLUXEL_SPEC]>] extends [never]
							? never
							: PartsConfigInput<SpecPartsMap<C[typeof PLUXEL_SPEC]>, Depth>
					>
			: never

type SpecConfigOutput<C, Depth extends 0[] = []> =
	IsErasedPluginConstructor<C> extends true
		? Record<string, unknown>
		: typeof PLUXEL_SPEC extends keyof C
			? HasOptionalKey<C[typeof PLUXEL_SPEC], 'config'> extends true
				? Record<string, unknown>
				: CombineConfig<
						[SpecOwnConfigSchema<C[typeof PLUXEL_SPEC]>] extends [never]
							? never
							: StandardSchemaV1.InferOutput<SpecOwnConfigSchema<C[typeof PLUXEL_SPEC]>>,
						[SpecPartsMap<C[typeof PLUXEL_SPEC]>] extends [never]
							? never
							: PartsConfigOutput<SpecPartsMap<C[typeof PLUXEL_SPEC]>, Depth>
					>
			: never

/** Raw config input type derived recursively from `P[PLUXEL_SPEC]`, or `never` when unconfigured. */
export type PluginSpecConfigInput<P> = SpecConfigInput<P>

/** Validated config output type derived recursively from `P[PLUXEL_SPEC]`, or `never` when unconfigured. */
export type PluginSpecConfigOutput<P> = SpecConfigOutput<P>

type CheckSpecOverlap<Spec> = [SpecOwnConfigSchema<Spec>] extends [never]
	? unknown
	: [SpecPartsMap<Spec>] extends [never]
		? unknown
		: Extract<
					keyof SpecPartsMap<Spec> & string,
					`${ConfigKeys<StandardSchemaV1.InferInput<SpecOwnConfigSchema<Spec>>>}`
			  > extends infer Conflict extends string
			? [Conflict] extends [never]
				? unknown
				: ConfigSchemaError<`PluginPart field "${Conflict}" conflicts with an owner config key.`>
			: unknown

type CheckSpecConfig<Spec> = [SpecOwnConfigSchema<Spec>] extends [never]
	? unknown
	: ConfigSchemaGuard<SpecOwnConfigSchema<Spec>>

type CheckSpecParts<Spec, Depth extends 0[] = []> = Depth['length'] extends 6
	? unknown
	: [SpecPartsMap<Spec>] extends [never]
		? unknown
		: {
				readonly [K in keyof SpecPartsMap<Spec>]: PartSpecGuard<
					SpecPartsMap<Spec>[K],
					[...Depth, 0]
				>
			}[keyof SpecPartsMap<Spec>]

type PartSpecGuard<Part, Depth extends 0[] = []> = typeof PLUXEL_SPEC extends keyof Part
	? {} extends Pick<Part, typeof PLUXEL_SPEC>
		? unknown
		: CheckSpecConfig<Part[typeof PLUXEL_SPEC]> &
				CheckSpecOverlap<Part[typeof PLUXEL_SPEC]> &
				CheckSpecParts<Part[typeof PLUXEL_SPEC], Depth>
	: unknown

/** Compile-time guard verifying `[PLUXEL_SPEC]` schema validity and owner/Part key disjointness. */
export type PluginSpecGuard<C> =
	IsErasedPluginConstructor<C> extends true
		? unknown
		: typeof PLUXEL_SPEC extends keyof C
			? CheckSpecConfig<C[typeof PLUXEL_SPEC]> &
					CheckSpecOverlap<C[typeof PLUXEL_SPEC]> &
					CheckSpecParts<C[typeof PLUXEL_SPEC]>
			: unknown

/** Recursive readonly projection matching the deep-frozen normalized config value. */
export type ConfigSnapshot<T> = T extends
	| Date
	| Map<unknown, unknown>
	| Set<unknown>
	| Uint8Array
	| Blob
	? T
	: T extends readonly unknown[]
		? { readonly [K in keyof T]: ConfigSnapshot<T[K]> }
		: T extends object
			? { readonly [K in keyof T]: ConfigSnapshot<T[K]> }
			: T

/** The injected config snapshot for a declaration, carrying its schema type for config operations. */
export type ConfigHandle<S extends StandardSchemaV1> = ConfigSnapshot<
	StandardSchemaV1.InferOutput<S>
> & { readonly [CONFIG_HANDLE_SCHEMA]?: S }

type OpenConfigPath = readonly [string, ...string[]]
type InputConfigPath<T, Depth extends 0[] = []> = true extends IsAny<T> | IsUnknown<T>
	? OpenConfigPath
	: T extends object
		? IsSecretInput<T> extends true
			? never
			: T extends ConfigAtomicObject | readonly unknown[]
				? never
				: Depth['length'] extends 6
					? OpenConfigPath
					: {
							[K in keyof T & (string | number)]:
								| readonly [`${K}`]
								| readonly [`${K}`, ...InputConfigPath<Exclude<T[K], undefined>, [...Depth, 0]>]
						}[keyof T & (string | number)]
		: never

/** A nonempty path relative to a config input object or Standard Schema. */
export type ConfigPath<T> = InputConfigPath<
	T extends StandardSchemaV1 ? StandardSchemaV1.InferInput<T> : T
>

export type ConfigInputPatch<T> =
	T extends SecretInput<infer Input>
		? Input
		: T extends
					| Date
					| ReadonlyMap<unknown, unknown>
					| ReadonlySet<unknown>
					| Blob
					| Uint8Array
					| readonly unknown[]
			? T
			: T extends object
				? { readonly [K in keyof T]?: ConfigInputPatch<T[K]> }
				: T

export type ConfigPatch<T, Path = readonly string[]> = Readonly<{
	set?: ConfigInputPatch<T> & object
	remove?: readonly Path[]
}>

export type PluginConfigChange<T = Record<string, unknown>> = ConfigPatch<T, readonly string[]>

export type ConfigResetOptions<Path = readonly string[]> = Readonly<{
	expectedManagedRevision: string
	paths?: readonly Path[]
}>

export type ConfigApplyFailure = Readonly<{
	code: 'listener_not_registered' | 'listener_failed' | 'generation_changed' | 'restart_required'
	message: string
	path?: readonly string[]
}>

/** Host-confirmed owner-local view. Sibling PluginPart inputs and graph reports stay private. */
export type PluginOwnConfigResult<T> =
	| Readonly<{
			ok: true
			config: ConfigSnapshot<T>
			managedInput: Readonly<Record<string, unknown>> | null
			managedRevision: string
			mode: HostInputMode
			readonly: boolean
			shadowedPaths: readonly (readonly string[])[]
			secrets: readonly HostConfigSecret[]
			desiredRevision: number
			appliedRevision: number | null
			application: 'applied' | 'deferred' | 'saved-not-applied'
			applyFailure?: ConfigApplyFailure
			persistence:
				| Readonly<{ status: 'unchanged' }>
				| Readonly<{ status: 'confirmed'; retention: 'session' | 'declared-durable' | 'unknown' }>
	  }>
	| Readonly<{
			ok: false
			code: 'validation_failed'
			message: string
			errors: ConfigValidationErrors
	  }>
	| Readonly<{
			ok: false
			code: 'revision_conflict'
			message: string
			managedRevision: string
	  }>
	| Readonly<{
			ok: false
			code:
				| 'invalid_input'
				| 'node_unavailable'
				| 'config_not_found'
				| 'mutation_rejected'
				| 'persistence_failed'
				| 'generation_changed'
				| 'host_busy'
				| 'unlock_required'
			message: string
	  }>

/** One persisted desired config notification for the declaration owned by this Plugin/Part. */
export type ConfigUpdate<T extends object> = Readonly<{
	/** Last declaration snapshot confirmed by every changed listener in the owning generation. */
	applied: ConfigSnapshot<T>
	/** Persisted declaration snapshot the current generation is being asked to handle. */
	desired: ConfigSnapshot<T>
	/** Aborted when the owning generation is withdrawn; this is not an operation timeout. */
	signal: AbortSignal
}>

/** Resolve to acknowledge handling, or request a new generation that will consume the saved value. */
export type ConfigUpdateListener<T extends object> = (
	update: ConfigUpdate<T>,
) =>
	| void
	| Readonly<{ restartRequired: true }>
	| Promise<void | Readonly<{ restartRequired: true }>>

/** Strongly-typed owner config read/write control handle acquired during `init(init)`. */
export interface ConfigControl<in out S extends StandardSchemaV1> {
	/** Read this declaration's effective value and the Host editing baseline. */
	get(): Promise<PluginOwnConfigResult<StandardSchemaV1.InferOutput<S>>>
	/** Conditionally save a patch of raw inputs relative to this declaration. */
	patch(
		change: NoInfer<ConfigPatch<StandardSchemaV1.InferInput<S>, ConfigPath<S>>>,
		options: { readonly expectedManagedRevision: string },
	): Promise<PluginOwnConfigResult<StandardSchemaV1.InferOutput<S>>>
	/** Clear this declaration's saved layer, or selected relative paths within it. */
	reset(
		options: NoInfer<ConfigResetOptions<ConfigPath<S>>>,
	): Promise<PluginOwnConfigResult<StandardSchemaV1.InferOutput<S>>>
}
