import type { HostConfigSecret, HostInputMode, SecretInput } from '../../services/config/secret'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { Context } from '../../context/Context'
import {
	accessPluginConfig,
	registerPluginConfigUpdateListener,
	type PluginConfigOperation,
} from './ConfigUpdate'
import type { ConfigValidationErrors } from '../../services/config/types'

const CONFIG_SENTINEL = Symbol('pluxel:config:sentinel')

const SENTINEL = Object.freeze(
	Object.defineProperty(Object.create(null) as Record<PropertyKey, unknown>, CONFIG_SENTINEL, {
		value: true,
	}),
)

const ownerByFacade = new WeakMap<PluginConfigs, Context>()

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
export type PluginConfigChange<T = Record<string, unknown>> = Readonly<{
	set?: ConfigInputPatch<T> & object
	remove?: readonly (readonly string[])[]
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

type ConfigResetOptions = Readonly<{
	expectedManagedRevision: string
	paths?: readonly (readonly string[])[]
}>

/** A Plugin may declare one object schema through one class-field initializer. */
export class PluginConfigs {
	use<TSchema extends StandardSchemaV1>(
		_schema: TSchema,
	): ConfigSnapshot<StandardSchemaV1.InferOutput<TSchema>> {
		return SENTINEL as ConfigSnapshot<StandardSchemaV1.InferOutput<TSchema>>
	}

	/** Read this declaration's effective value and the Host editing baseline. */
	get<S extends StandardSchemaV1>(
		schema: S,
	): Promise<PluginOwnConfigResult<StandardSchemaV1.InferOutput<S>>>
	get<T extends object>(current: Readonly<T>): Promise<PluginOwnConfigResult<T>>
	get(selection: object): Promise<PluginOwnConfigResult<unknown>> {
		return accessPluginConfig(ownerByFacade.get(this), selection, { kind: 'get' })
	}

	/** Conditionally save a patch of raw inputs relative to this declaration. */
	patch<S extends StandardSchemaV1>(
		schema: S,
		change: PluginConfigChange<StandardSchemaV1.InferInput<S>>,
		options: { readonly expectedManagedRevision: string },
	): Promise<PluginOwnConfigResult<StandardSchemaV1.InferOutput<S>>>
	patch<T extends object>(
		current: Readonly<T> & (T extends StandardSchemaV1 ? never : unknown),
		change: PluginConfigChange,
		options: { readonly expectedManagedRevision: string },
	): Promise<PluginOwnConfigResult<T>>
	patch(
		selection: object,
		change: unknown,
		options: { readonly expectedManagedRevision: string },
	): Promise<PluginOwnConfigResult<unknown>> {
		return this.mutate(selection, { kind: 'patch', change }, options?.expectedManagedRevision)
	}

	/** Clear this declaration's saved layer, or selected relative paths within it. */
	reset<S extends StandardSchemaV1>(
		schema: S,
		options: ConfigResetOptions,
	): Promise<PluginOwnConfigResult<StandardSchemaV1.InferOutput<S>>>
	reset<T extends object>(
		current: Readonly<T>,
		options: ConfigResetOptions,
	): Promise<PluginOwnConfigResult<T>>
	reset(selection: object, options: ConfigResetOptions): Promise<PluginOwnConfigResult<unknown>> {
		return this.mutate(
			selection,
			{ kind: 'reset', paths: options?.paths },
			options?.expectedManagedRevision,
		)
	}

	private async mutate(
		selection: object,
		operation: PluginConfigOperation,
		revision: string | undefined,
	): Promise<PluginOwnConfigResult<unknown>> {
		if (typeof revision !== 'string' || !revision)
			return {
				ok: false,
				code: 'invalid_input',
				message: 'Config writes require an expectedManagedRevision.',
			}
		return accessPluginConfig(ownerByFacade.get(this), selection, operation, revision)
	}

	/** Register once during this config field owner's init() window. */
	onUpdate<S extends StandardSchemaV1>(
		schema: S,
		listener: ConfigUpdateListener<StandardSchemaV1.InferOutput<S> & object>,
	): void
	onUpdate<T extends object>(current: Readonly<T>, listener: ConfigUpdateListener<T>): void
	onUpdate<T extends object>(selection: Readonly<T>, listener: ConfigUpdateListener<T>): void {
		const owner = ownerByFacade.get(this)
		if (!owner) {
			throw new Error(
				'[pluxel/core] configs.onUpdate() is only available through a Plugin/Part configs facade',
			)
		}
		registerPluginConfigUpdateListener(owner, selection, listener)
	}
}

/** @internal Bind config update registration to exactly one Plugin/Part owner Context. */
export function createPluginConfigs(owner: Context): PluginConfigs {
	const facade = new PluginConfigs()
	ownerByFacade.set(facade, owner)
	return facade
}

export function isConfigSentinel(value: unknown): boolean {
	return value === SENTINEL
}
