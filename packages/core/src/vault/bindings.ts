import { pluginNodePhysicalKey } from '../internal/plugin-address'
import { resolvePluginNodeAddress } from '../internal/plugin-target'
import type { PluginNodeAddress } from '../plugins/runtime/identity'
import { VaultError } from './error'
import { validateKey, validatePublicNamespace } from './paths'
import type {
	VaultListOptions,
	VaultMetadataScope,
	VaultMetadataScopeInput,
	VaultScope,
	VaultScopeInput,
} from './types'
import { cloneJson, freezeJson } from './value'

function fields(input: unknown, allowed: readonly string[], label: string): void {
	if (
		!input ||
		typeof input !== 'object' ||
		![Object.prototype, null].includes(Object.getPrototypeOf(input))
	)
		throw new VaultError('invalid_config', 'Vault ' + label + ' must be a plain object.')
	for (const key of Reflect.ownKeys(input)) {
		const field = Object.getOwnPropertyDescriptor(input, key)!
		if (
			typeof key !== 'string' ||
			!allowed.includes(key) ||
			!field.enumerable ||
			!('value' in field)
		)
			throw new VaultError('invalid_config', 'Unknown or invalid Vault ' + label + ' field.')
	}
}

function ownerOf(input: VaultScopeInput): VaultScope {
	if (input.namespace !== undefined) validateKey(input.namespace)
	try {
		return Object.freeze({
			owner: resolvePluginNodeAddress(input.owner),
			...(input.namespace === undefined ? {} : { namespace: input.namespace }),
		})
	} catch {
		throw new VaultError('invalid_config', 'Vault scope requires a valid Plugin node target.')
	}
}

export function snapshotVaultScope(input: VaultScopeInput): VaultScope {
	fields(input, ['owner', 'namespace'], 'scope')
	return ownerOf(input)
}

/** Capture deployment inputs before Host IO and reject conflicting authoritative records. */
export function snapshotVaultBindings(
	records: readonly VaultBindingRecord[],
): readonly VaultBindingRecord[] {
	if (!Array.isArray(records)) throw new TypeError('[core.vault] bindings must be an array')
	const keys = new Set<string>()
	return Object.freeze(
		records.map((record) => {
			if (!record || typeof record !== 'object' || Array.isArray(record))
				throw new TypeError('[core.vault] binding must be an object')
			for (const key of Reflect.ownKeys(record)) {
				if (
					typeof key !== 'string' ||
					!['owner', 'namespace', 'key', 'value', 'source'].includes(key)
				)
					throw new TypeError(`[core.vault] Unknown binding field: ${String(key)}`)
				if (!('value' in Object.getOwnPropertyDescriptor(record, key)!))
					throw new TypeError('[core.vault] binding cannot contain accessors')
			}
			validateKey(record.key)
			if (record.namespace !== undefined) validateKey(record.namespace)
			if (record.source !== 'env' && record.source !== 'file' && record.source !== 'code')
				throw new TypeError('[core.vault] binding source must be env, file or code')
			const owner = resolvePluginNodeAddress(record.owner)
			const identity = JSON.stringify([
				pluginNodePhysicalKey(owner),
				record.namespace ?? null,
				record.key,
			])
			if (keys.has(identity))
				throw new VaultError('invalid_config', 'Duplicate Vault deployment binding.')
			keys.add(identity)
			return Object.freeze({
				...record,
				owner,
				value:
					record.value instanceof Uint8Array
						? record.value.slice()
						: record.value === undefined
							? undefined
							: freezeJson(cloneJson(record.value)),
			})
		}),
	)
}

/** Snapshot the exact owner and name categories the caller may enumerate. */
export function snapshotVaultMetadataScope(scope: VaultMetadataScopeInput): VaultMetadataScope {
	fields(scope, ['owner', 'namespace', 'kv', 'blobs'], 'metadata scope')
	validatePublicNamespace(scope.namespace)
	const { kv, blobs } = scope
	if (
		(kv !== undefined && typeof kv !== 'boolean') ||
		(blobs !== undefined && typeof blobs !== 'boolean') ||
		(kv !== true && blobs !== true)
	)
		throw new VaultError('invalid_config', 'Select KV or blobs for Vault metadata.')
	return Object.freeze({
		...ownerOf(scope),
		kv: kv === true,
		blobs: blobs === true,
	})
}

export function validatePrefix(prefix: string): void {
	if (
		typeof prefix !== 'string' ||
		prefix.length > 512 ||
		/[\uD800-\uDFFF]/u.test(prefix) ||
		[...prefix].some((character) => character.charCodeAt(0) < 32)
	)
		throw new VaultError('invalid_config', 'Invalid Vault prefix.')
}

export function snapshotVaultList(options: VaultListOptions = {}): VaultListOptions {
	fields(options, ['prefix', 'after', 'limit', 'signal'], 'list options')
	if (options.prefix !== undefined) validatePrefix(options.prefix)
	if (options.after !== undefined) validateKey(options.after)
	if (
		options.limit !== undefined &&
		(!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 1000)
	)
		throw new VaultError('invalid_config', 'Vault list limit must be between 1 and 1000.')
	return { ...options }
}

/** Validated deployment records injected by Host before Plugin admission. */
export type VaultBindingRecord = Readonly<{
	owner: PluginNodeAddress
	namespace?: string
	key: string
	value: unknown
	source: 'env' | 'file' | 'code'
}>
