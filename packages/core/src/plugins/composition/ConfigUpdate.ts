import { hasConfigSecrets } from '../../services/config/secret'
import { NO_CONFIG_PARTS } from '../runtime/part-definition'
import {
	immutableConfigRecord,
	configValueEqual,
	exposeConfigRecord,
	sliceImmutableConfigRecord,
} from '../../services/config/immutable'
import type { Context } from '../../context/Context'
import { enterOwnerInvocation, openOwnerInvocationSignal } from '../../internal/owner-invocations'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { ConfigUpdateListener, PluginOwnConfigResult } from '../spec'

type ConfigRecord = Readonly<Record<string, unknown>>

export type ConfigFieldBinding = {
	readonly schema: StandardSchemaV1
	readonly target: Record<string, unknown>
	readonly fieldName: string
	readonly ctx: Context
	readonly path: readonly string[]
	readonly childKeys: Readonly<Record<string, true>>
	current: ConfigRecord
	listener?: ConfigUpdateListener<Record<string, unknown>>
}

export type PluginConfigAccess = Readonly<{
	owner: Context
	path: readonly string[]
	childKeys: Readonly<Record<string, true>>
	signal: AbortSignal
}>
export type PluginConfigOperation =
	| Readonly<{ kind: 'get' }>
	| Readonly<{ kind: 'patch'; change: unknown }>
	| Readonly<{ kind: 'reset'; paths?: readonly (readonly string[])[] }>

type ConfigAccessHandler = (
	scope: PluginConfigAccess,
	operation: PluginConfigOperation,
	expectedManagedRevision?: string,
) => Promise<PluginOwnConfigResult<Record<string, unknown>>>
const hostAccess = new WeakMap<Context, ConfigAccessHandler>()
const configByOwner = new WeakMap<Context, ConfigFieldBinding>()

export function installPluginConfigAccess(ctx: Context, handler: ConfigAccessHandler): void {
	hostAccess.set(ctx.root, handler)
}
export async function accessPluginConfig(
	owner: Context | undefined,
	selection: object,
	operation: PluginConfigOperation,
	expectedManagedRevision?: string,
): Promise<PluginOwnConfigResult<Record<string, unknown>>> {
	const binding = owner && configByOwner.get(owner)
	if (
		!owner ||
		!binding ||
		(selection !== binding.schema && fieldByValue.get(selection) !== binding)
	) {
		return {
			ok: false,
			code: 'invalid_input',
			message: 'Config access requires this Plugin or Part’s schema or injected field.',
		}
	}
	const signal = openOwnerInvocationSignal(owner)
	if (!signal)
		return {
			ok: false,
			code: 'generation_changed',
			message: 'Plugin generation has been withdrawn.',
		}
	const handler = hostAccess.get(owner.root)
	if (!handler)
		return {
			ok: false,
			code: 'mutation_rejected',
			message: 'This root has no managed config writer.',
		}
	return handler(
		{ owner, path: binding.path, childKeys: binding.childKeys, signal },
		operation,
		expectedManagedRevision,
	)
}
export type PluginConfigNotificationResult =
	| Readonly<{ status: 'applied' }>
	| Readonly<{ status: 'listener_not_registered'; path: readonly string[] }>
	| Readonly<{ status: 'listener_failed'; path: readonly string[] }>
	| Readonly<{ status: 'restart_required'; path: readonly string[] }>
	| Readonly<{ status: 'generation_changed' }>

const fieldByValue = new WeakMap<object, ConfigFieldBinding>()

export function assertPluginConfigOwnership(owner: Context, selection: unknown, api: string): void {
	if (!selection || typeof selection !== 'object' || Array.isArray(selection)) {
		throw new TypeError(`[pluxel/core] ${api} requires an injected object config field or schema`)
	}
	const registered = configByOwner.get(owner)
	const binding =
		registered && Object.is(registered.schema, selection) ? registered : fieldByValue.get(selection)
	if (!binding) {
		throw new TypeError(
			`[pluxel/core] ${api} must receive this generation's injected config field or schema`,
		)
	}
	if (binding.ctx !== owner) {
		throw new Error(`[pluxel/core] ${api} config field belongs to another Plugin/Part owner`)
	}
}

export function registerPluginConfigUpdateListener<T extends object>(
	owner: Context,
	current: Readonly<T>,
	listener: ConfigUpdateListener<T>,
): void {
	if (!current || typeof current !== 'object' || Array.isArray(current)) {
		throw new TypeError(
			'[pluxel/core] init.onConfigUpdate() requires an injected object config field',
		)
	}
	if (typeof listener !== 'function') {
		throw new TypeError('[pluxel/core] init.onConfigUpdate() listener must be a function')
	}
	const registered = configByOwner.get(owner)
	const binding =
		registered && Object.is(registered.schema, current) ? registered : fieldByValue.get(current)
	if (!binding) {
		throw new TypeError(
			"[pluxel/core] init.onConfigUpdate() must receive this generation's injected config field",
		)
	}
	if (binding.ctx !== owner) {
		throw new Error(
			'[pluxel/core] init.onConfigUpdate() config field belongs to another Plugin/Part owner',
		)
	}
	if (binding.listener) {
		throw new Error('[pluxel/core] init.onConfigUpdate() listener is already registered')
	}
	binding.listener = listener as ConfigUpdateListener<Record<string, unknown>>
}

export function assignPluginConfigField(input: {
	schema: StandardSchemaV1
	target: object
	fieldName: string
	value: ConfigRecord
	ctx: Context
	path: readonly string[]
	childKeys: Readonly<Record<string, true>>
}): ConfigFieldBinding {
	const target = input.target as Record<string, unknown>
	const current = sliceImmutableConfigRecord(
		input.value,
		input.childKeys === NO_CONFIG_PARTS ? undefined : input.childKeys,
	)
	const exposed = exposeConfigRecord(current)
	target[input.fieldName] = exposed
	const binding: ConfigFieldBinding = {
		schema: input.schema,
		target,
		fieldName: input.fieldName,
		ctx: input.ctx,
		path: input.path,
		childKeys: input.childKeys,
		current,
	}
	configByOwner.set(input.ctx, binding)
	fieldByValue.set(exposed, binding)
	return binding
}

export async function notifyPluginConfigFields(
	owner: Context,
	fields: readonly ConfigFieldBinding[] | undefined,
	desired: ConfigRecord,
): Promise<PluginConfigNotificationResult> {
	if (!fields) {
		const binding = configByOwner.get(owner)
		if (!binding) throw new Error('[pluxel/core] Running Plugin generation has no config binding')
		fields = [binding]
	}
	const changed = fields
		.map((field) => ({ field, desired: selectDeclarationSlice(desired, field) }))
		.filter(({ field, desired: next }) => !configValueEqual(field.current, next))

	if (changed.length === 0) {
		return Object.freeze({ status: 'applied' })
	}

	const missing = changed.find(({ field }) => field.listener === undefined)
	if (missing) {
		return Object.freeze({ status: 'listener_not_registered', path: missing.field.path })
	}

	for (const item of changed) {
		let lease
		try {
			lease = enterOwnerInvocation(item.field.ctx)
		} catch {
			return Object.freeze({ status: 'generation_changed' })
		}
		try {
			const update = await item.field.listener!(
				Object.freeze({
					applied: exposeConfigRecord(item.field.current),
					desired: immutableConfigRecord(item.desired),
					signal: lease.signal,
				}),
			)
			if (lease.signal.aborted) return Object.freeze({ status: 'generation_changed' })
			if (update && update.restartRequired)
				return Object.freeze({ status: 'restart_required', path: item.field.path })
		} catch (error) {
			if (lease.signal.aborted) return Object.freeze({ status: 'generation_changed' })
			item.field.ctx.logger.error(
				'Plugin config update listener failed',
				hasConfigSecrets(item.field.schema) ? undefined : { error },
			)
			return Object.freeze({ status: 'listener_failed', path: item.field.path })
		} finally {
			lease.dispose()
		}
	}

	for (const item of changed) publishConfigField(item.field, item.desired)
	return Object.freeze({ status: 'applied' })
}

function selectDeclarationSlice(
	composite: ConfigRecord,
	binding: ConfigFieldBinding,
): ConfigRecord {
	let value: unknown = composite
	for (const segment of binding.path) {
		value =
			value && typeof value === 'object' ? (value as Record<string, unknown>)[segment] : undefined
	}
	const record = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
	return binding.childKeys === NO_CONFIG_PARTS
		? (record as ConfigRecord)
		: copyConfigField(record as ConfigRecord, binding.childKeys)
}

/** Each injected field needs a distinct identity, including two owners of the same schema. */
function copyConfigField(record: ConfigRecord, childKeys: Readonly<Record<string, true>>) {
	if (childKeys === NO_CONFIG_PARTS) return { ...record }
	return Object.fromEntries(
		Object.entries(record).filter(([key]) => !Object.hasOwn(childKeys, key)),
	)
}

function publishConfigField(binding: ConfigFieldBinding, value: ConfigRecord): void {
	binding.current = sliceImmutableConfigRecord(value)
	const exposed = exposeConfigRecord(binding.current)
	binding.target[binding.fieldName] = exposed
	fieldByValue.set(exposed, binding)
}
