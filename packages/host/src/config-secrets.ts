import { type Context, type PluginNodeAddress } from '@pluxel/core'
import {
	configSecretKey,
	configSecretPath,
	configValueEqual,
	hasConfigSecrets,
	requireVaultHost,
	visitConfigSecrets,
	type HostConfigSecret,
	type HostInputMode,
} from '@pluxel/core/internal'
import { decodeConfigRecord, encodeConfigRecord } from '@pluxel/core/internal/config-values'
import { ConfigValidationError, groupConfigIssues } from '@pluxel/core/services'
import { VaultError } from '@pluxel/core/vault'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { InputBindingError } from './bindings'
import { composeConfigInput, mergeRecord, snapshotConfigInput } from './config-records'
import {
	configHasPath,
	configPathContains,
	configValueAt,
	isConfigObject,
	omitConfigPath,
	setConfigPath,
} from './config-paths'
import type { DeclaredConfigSecret } from './input-bindings'
import { ConfigMutationRejectedError } from './mutation'

type RecordInput = Readonly<Record<string, unknown>>
export type SavedConfigSecrets = ReadonlyMap<string, unknown>
const emptySecrets: SavedConfigSecrets = new Map()

export type ConfigSecretLayers = Readonly<{
	declared: readonly DeclaredConfigSecret[]
	saved: SavedConfigSecrets
	locked?: true
	unavailable?: true
	sealed?: boolean
	writable?: boolean
}>

export const noConfigSecrets: ConfigSecretLayers = Object.freeze({
	declared: [],
	saved: emptySecrets,
})

/** Reject a YAML key even when its serialized value is undefined. */
export function assertNoPlaintextSecrets(
	schema: StandardSchemaV1,
	input: RecordInput,
	shape: RecordInput,
): void {
	visitConfigSecrets(
		schema,
		shape,
		({ path }) => {
			if (configHasPath(input, path))
				throw new InputBindingError(
					'secret_in_plaintext_config',
					`Secret field at ${configSecretKey(path)} cannot be stored in plaintext configuration; configure it via Vault or fromEnv()/fromFile()/fromSecret().`,
					path,
				)
		},
		[],
		true,
	)
}

export function redactConfig(
	schema: StandardSchemaV1,
	value: RecordInput,
	shape: RecordInput = value,
): RecordInput {
	if (!hasConfigSecrets(schema)) return value
	const copy = mergeRecord(undefined, value)
	// Both raw and output shapes can establish an active variant or a concrete record key.
	for (const input of [shape, value]) {
		visitConfigSecrets(schema, input, ({ path }) => omitConfigPath(copy, path), [], true)
	}
	return snapshotConfigInput(copy)
}

function activeSecrets(schema: StandardSchemaV1, plain: RecordInput) {
	const keys = new Map<string, { path: readonly string[]; schema: StandardSchemaV1 }>()
	visitConfigSecrets(schema, plain, (node) => {
		if (node.path.length <= 1 || isConfigObject(configValueAt(plain, node.path.slice(0, -1)))) {
			keys.set(configSecretKey(node.path), node)
		}
	})
	return keys
}

export function composeConfigSecrets(
	schema: StandardSchemaV1,
	merged: RecordInput,
	mode: HostInputMode,
	layers: ConfigSecretLayers,
): {
	effective: Record<string, unknown>
	secrets: HostConfigSecret[]
	shadowedPaths: (readonly string[])[]
} {
	const selected = new Map<string, { metadata: HostConfigSecret; value: unknown }>()
	const declared = new Map(layers.declared.map((entry) => [configSecretKey(entry.path), entry]))
	const active = activeSecrets(schema, merged)
	const shadowedPaths: (readonly string[])[] = []
	for (const [key, { path }] of active) {
		const bound = declared.get(key)
		const stored = layers.saved.has(key)
		if (bound && (mode !== 'saved-first' || !stored)) {
			selected.set(key, {
				metadata: {
					path,
					source: bound.source,
					...(bound.name === undefined ? {} : { name: bound.name }),
					readonly: mode !== 'saved-first' || !layers.writable,
				},
				value: bound.value,
			})
			if (stored) shadowedPaths.push(path)
		} else if (stored && mode === 'declared-only') {
			shadowedPaths.push(path)
		} else if (stored) {
			selected.set(key, {
				metadata: { path, source: layers.sealed ? 'sealed' : 'saved', readonly: !layers.writable },
				value: layers.saved.get(key),
			})
			if (bound) shadowedPaths.push(path)
		}
	}
	const effective = mergeRecord(undefined, merged)
	for (const { metadata, value } of selected.values())
		setConfigPath(effective, metadata.path, value)
	return {
		effective,
		secrets: [...selected.values()].map(({ metadata }) => metadata),
		shadowedPaths,
	}
}

export async function readConfigSecrets(
	ctx: Context,
	owner: PluginNodeAddress,
	schema: StandardSchemaV1 | undefined,
	mode: HostInputMode,
	plain: RecordInput,
	bindings: readonly DeclaredConfigSecret[],
): Promise<ConfigSecretLayers> {
	if (schema && !hasConfigSecrets(schema)) return noConfigSecrets
	const vault = requireVaultHost(ctx.root)
	const config = vault.config(owner)
	const declared = schema ? config.declared(bindings) : []
	let state = await vault.admin.describe()
	const present = state.present && (await config.present())
	if (state.reason === 'unlock_required') {
		const covered =
			schema !== undefined &&
			mode === 'declared-first' &&
			[...activeSecrets(schema, plain).keys()].every((key) =>
				declared.some(({ path }) => configSecretKey(path) === key),
			)
		const unavailable = present && !covered && mode !== 'declared-only'
		return {
			declared,
			saved: emptySecrets,
			locked: true,
			...(unavailable ? { unavailable: true } : {}),
		}
	}
	if (!present)
		return { declared, saved: emptySecrets, writable: state.writable && mode !== 'declared-only' }
	if (!state.unlocked) state = await vault.admin.preflight()
	const saved = new Map<string, unknown>()
	let after: string | undefined
	do {
		const keys = await config.saved.keys({ after, limit: 1000 })
		for (const key of keys) {
			configSecretPath(key)
			const record = await config.saved.get(key)
			if (record.exists) saved.set(key, decodeConfigRecord({ value: record.value }).value)
		}
		after = keys.length === 1000 ? keys.at(-1) : undefined
	} while (after !== undefined)
	return {
		declared,
		saved,
		sealed: state.backend === 'sealed',
		writable: state.writable && mode !== 'declared-only',
	}
}

export type ConfigSecretChange = Readonly<{
	before: SavedConfigSecrets
	after: SavedConfigSecrets
}>
export type ConfigInputCandidate = Readonly<{
	managed: RecordInput | null
	plain: RecordInput
	effective: RecordInput
	layers: ConfigSecretLayers
	change: ConfigSecretChange
}>
export type ConfigInputEdit = Readonly<{
	managed: RecordInput | null
	remove?: readonly (readonly string[])[]
	reset?: Readonly<{ path: readonly string[]; exclude?: Readonly<Record<string, true>> }>
}>

export async function splitConfigEdit(input: {
	schema: StandardSchemaV1
	declared: RecordInput
	mode: HostInputMode
	current: RecordInput | null
	edited: ConfigInputEdit
	layers: ConfigSecretLayers
}): Promise<ConfigInputCandidate> {
	const { schema, declared, mode, current, edited, layers } = input
	let managed = edited.managed === null ? null : mergeRecord(undefined, edited.managed)
	const remove = edited.remove ?? []
	const before = activeSecrets(schema, composeConfigInput(declared, current ?? undefined, mode))
	const after = new Map(layers.saved)
	const candidates = new Map<string, { path: readonly string[]; schema: StandardSchemaV1 }>()
	const editShape = mergeRecord(declared, managed ?? undefined)
	const activePaths = activeSecrets(schema, editShape)
	visitConfigSecrets(
		schema,
		editShape,
		({ path, schema: secretSchema }) =>
			candidates.set(configSecretKey(path), { path, schema: secretSchema }),
		[],
		true,
	)
	for (const { path } of [...before.values(), ...candidates.values()]) {
		if (remove.some((entry) => entry.length > path.length && configPathContains(path, entry)))
			throw new TypeError(`Cannot edit inside the atomic credential at ${configSecretKey(path)}.`)
	}
	for (const [key] of after) {
		const path = configSecretPath(key)
		const reset = edited.reset
		if (
			remove.some((entry) => configPathContains(entry, path)) ||
			(reset &&
				configPathContains(reset.path, path) &&
				!Object.hasOwn(reset.exclude ?? {}, path[reset.path.length] ?? ''))
		)
			after.delete(key)
		else {
			const parent = path.slice(0, -1)
			if (
				managed &&
				parent.length > 0 &&
				current &&
				configHasPath(current, parent) &&
				!configHasPath(managed, parent)
			) {
				setConfigPath(managed, parent, {})
			}
		}
	}
	let extracted = false
	for (const [key, { path, schema: credentialSchema }] of candidates) {
		if (!managed || !configHasPath(managed, path)) continue
		const value = configValueAt(managed, path)
		if (!activePaths.has(key))
			throw new TypeError(`Credential path ${key} is outside the selected configuration branch.`)
		omitConfigPath(managed, path)
		extracted = true
		for (let end = path.length - 1; end > 0; --end) {
			const parent = path.slice(0, end)
			const parentValue = configValueAt(managed, parent)
			if (
				!isConfigObject(parentValue) ||
				Object.keys(parentValue).length > 0 ||
				(current && configHasPath(current, parent)) ||
				!configHasPath(declared, parent)
			)
				break
			omitConfigPath(managed, parent)
		}
		if (value === undefined) throw new TypeError(`Use remove to clear the credential at ${key}.`)
		try {
			const result = await credentialSchema['~standard'].validate(value)
			if (result.issues) throw new Error('Invalid credential')
		} catch {
			throw new ConfigValidationError(
				'Invalid configuration credential.',
				groupConfigIssues([
					{
						path: [...path],
						message: 'Credential does not satisfy its declared schema.',
					},
				]),
			)
		}
		after.set(key, value)
	}
	if (extracted && current === null && managed && Object.keys(managed).length === 0) managed = null
	const plain = composeConfigInput(declared, managed ?? undefined, mode)
	const active = activeSecrets(schema, plain)
	if (hasConfigSecrets(schema)) {
		for (const key of after.keys()) if (!active.has(key)) after.delete(key)
	}
	const next = { ...layers, saved: after }
	const { effective } = composeConfigSecrets(schema, plain, mode, next)
	return { managed, plain, effective, layers: next, change: { before: layers.saved, after } }
}

export function configSecretChangeExists(change: ConfigSecretChange): boolean {
	return (
		change.before.size !== change.after.size ||
		[...change.before].some(
			([key, value]) => !change.after.has(key) || !configValueEqual(value, change.after.get(key)),
		)
	)
}

export function requireWritableConfigVault(layers: ConfigSecretLayers, mode: HostInputMode): void {
	if (layers.locked)
		throw new VaultError('missing_identity', 'Unlock the Vault to edit configuration credentials.')
	if (!layers.writable || mode === 'declared-only')
		throw new ConfigMutationRejectedError('config credential mutation')
}

/** Commit credentials, confirm YAML, then remove obsolete records. */
export async function persistConfigSecrets(
	ctx: Context,
	owner: PluginNodeAddress,
	change: ConfigSecretChange,
	writeYaml: () => Promise<void>,
	yamlChanged: boolean,
): Promise<void> {
	if (!configSecretChangeExists(change)) {
		if (yamlChanged) await writeYaml()
		return
	}
	const { before, after } = change
	const vault = requireVaultHost(ctx.root).config(owner).saved
	const puts = [...after].filter(
		([key, value]) => !before.has(key) || !configValueEqual(before.get(key), value),
	)
	const removed = [...before.keys()].filter((key) => !after.has(key))
	const encode = async (items: Iterable<readonly [string, unknown]>) =>
		Promise.all(
			[...items].map(async ([key, value]) => {
				const encoded = await encodeConfigRecord({ value })
				return [key, encoded.value] as const
			}),
		)
	const prepared = await encode(puts)
	const write = (set: readonly (readonly [string, unknown])[], remove: readonly string[]) =>
		vault.batch((tx) => {
			for (const [key, value] of set) tx.set(key, value)
			for (const key of remove) tx.delete(key)
		})
	if (!yamlChanged) {
		await write(prepared, removed)
		return
	}
	if (prepared.length > 0) await write(prepared, [])
	try {
		await writeYaml()
	} catch (error) {
		if (prepared.length > 0) {
			try {
				const restore = await encode(
					puts.filter(([key]) => before.has(key)).map(([key]) => [key, before.get(key)] as const),
				)
				await write(
					restore,
					puts.filter(([key]) => !before.has(key)).map(([key]) => key),
				)
			} catch {
				ctx.logger.error(
					'Could not restore configuration credentials after a deployment write failure.',
				)
			}
		}
		throw error
	}
	if (removed.length > 0) {
		try {
			await write([], removed)
		} catch (error) {
			ctx.logger.warn(
				'Deployment was saved, but orphaned configuration credentials could not be deleted.',
				{ error },
			)
		}
	}
}

export function collectConfigSecretOrphans(
	schema: StandardSchemaV1,
	plain: RecordInput,
	layers: ConfigSecretLayers,
): ConfigSecretChange {
	const active = activeSecrets(schema, plain)
	return {
		before: layers.saved,
		after: new Map([...layers.saved].filter(([key]) => active.has(key))),
	}
}
