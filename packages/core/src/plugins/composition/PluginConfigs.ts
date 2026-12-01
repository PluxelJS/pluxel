import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { Context } from '../../context/Context'
import { accessPluginConfig, registerPluginConfigUpdateListener } from './ConfigUpdate'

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

export type ConfigInputPatch<T> = T extends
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

/** Host-confirmed owner-local view. Sibling PluginPart inputs and graph reports stay private. */
export type PluginOwnConfigResult<T> =
	| Readonly<{
			ok: true
			config: ConfigSnapshot<T>
			managedRevision: string
			desiredRevision: number
			appliedRevision: number | null
			application: 'applied' | 'deferred' | 'saved-not-applied'
			persistence:
				| Readonly<{ status: 'unchanged' | 'unknown' }>
				| Readonly<{ status: 'confirmed'; retention: 'session' | 'declared-durable' | 'unknown' }>
	  }>
	| Readonly<{
			ok: false
			code:
				| 'invalid_input'
				| 'node_unavailable'
				| 'config_not_found'
				| 'mutation_rejected'
				| 'revision_conflict'
				| 'persistence_failed'
				| 'validation_failed'
				| 'generation_changed'
				| 'host_busy'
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

/** A generation-bound config notification. Resolve to acknowledge handling; rejection is not rolled back. */
export type ConfigUpdateListener<T extends object> = (
	update: ConfigUpdate<T>,
) => void | Promise<void>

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
	): Promise<PluginOwnConfigResult<StandardSchemaV1.InferOutput<S>>> {
		return accessPluginConfig(ownerByFacade.get(this), schema) as Promise<
			PluginOwnConfigResult<StandardSchemaV1.InferOutput<S>>
		>
	}

	/** Conditionally save a patch of raw inputs relative to this declaration. */
	patch<S extends StandardSchemaV1>(
		schema: S,
		change: PluginConfigChange<StandardSchemaV1.InferInput<S>>,
		options: { readonly expectedManagedRevision: string },
	): Promise<PluginOwnConfigResult<StandardSchemaV1.InferOutput<S>>> {
		if (
			!change ||
			typeof options?.expectedManagedRevision !== 'string' ||
			!options.expectedManagedRevision
		)
			throw new TypeError('configs.patch requires a change and an expectedManagedRevision')
		return accessPluginConfig(
			ownerByFacade.get(this),
			schema,
			change as PluginConfigChange,
			options.expectedManagedRevision,
		) as Promise<PluginOwnConfigResult<StandardSchemaV1.InferOutput<S>>>
	}

	/** Register once during this config field owner's init() window. */
	onUpdate<T extends object>(current: Readonly<T>, listener: ConfigUpdateListener<T>): void {
		const owner = ownerByFacade.get(this)
		if (!owner) {
			throw new Error(
				'[pluxel/core] configs.onUpdate() is only available through a Plugin/Part configs facade',
			)
		}
		registerPluginConfigUpdateListener(owner, current, listener)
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
