import { DeploymentRevisionConflict } from './document-storage'
import {
	formatPluginDefinitionReference,
	formatPluginNodeReference,
	parsePluginDefinitionReference,
	parsePluginNodeReference,
	type HostDocumentStorage,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	MAX_DOCUMENT_BYTES,
	configValueEqual,
	prepareConfigValue,
	validateVaultKey,
} from '@pluxel/core/internal'
import type { PluginConfigRecordSnapshot } from '@pluxel/core/services'
import { hash } from 'ohash'
import { YAMLException } from 'js-yaml'
import { YAMLParseError } from 'yaml'
import { assertDataObject, snapshotConfigInput } from './config-records'
import {
	deploymentNodeRange,
	deploymentPathAt,
	deploymentSyntax,
	editDeploymentText,
	locateDeploymentField,
} from './deployment-edit'
import { isDeploymentMapping, loadDeploymentYaml, YamlValueError } from './deployment-yaml'
import { HOST_GLOBAL_POLICY_FIELDS, type HostPolicyInput } from './policy'
import { canonicalHostPolicyInput } from './policy-input'

type Fields = Record<string, unknown>
type NodeFields = Record<string, Fields>
export type VaultInventoryRecord = Readonly<{
	owner: string
	namespace?: string
	observedAt: string
	kv?: readonly string[]
	blobs?: readonly string[]
}>
type DocumentTree = {
	version: 1
	pluginNodes?: NodeFields
	policy?: Fields
	vaultInventory?: readonly VaultInventoryRecord[]
}
export type DeploymentObservation = Readonly<{
	state: 'session' | 'confirmed' | 'pending-policy' | 'rejected' | 'unknown'
	revision?: string
	error?: string
}>
type SourceLocation = { line: number; column: number }
export type DeploymentDocument = {
	tree: DocumentTree
	records: readonly PluginConfigRecordSnapshot[]
	policy: HostPolicyInput
	vaultInventory?: readonly VaultInventoryRecord[]
	locate(path: readonly (string | number)[]): SourceLocation | undefined
}

function address(ref: string) {
	const owner = parsePluginNodeReference(ref)
	if (formatPluginNodeReference(owner) !== ref)
		throw new TypeError(`Noncanonical node reference: ${ref}`)
	return owner
}
function definition(ref: string) {
	const owner = parsePluginDefinitionReference(ref)
	if (formatPluginDefinitionReference(owner) !== ref)
		throw new TypeError(`Noncanonical definition reference: ${ref}`)
	return owner
}

export class DeploymentDocumentError extends Error {
	constructor(
		readonly stage: 'yaml' | 'deployment',
		readonly path: readonly (string | number)[],
		readonly location: SourceLocation | undefined,
		readonly reason: string,
		cause?: unknown,
	) {
		super(
			`Cannot load pluxel.yaml${location ? `:${location.line}:${location.column}` : ''}${path.length > 0 ? ` (${path.join('.')})` : ''}: ${reason}`,
			{ cause },
		)
	}
}

export function parseDeploymentDocument(text: string): DeploymentDocument {
	// ASCII length is a byte lower bound; UTF-8 uses at most three bytes per UTF-16 code unit.
	if (text.length > MAX_DOCUMENT_BYTES)
		throw new RangeError(
			`pluxel.yaml is at least ${text.length} UTF-8 bytes; limit is ${MAX_DOCUMENT_BYTES}`,
		)
	if (text.length > MAX_DOCUMENT_BYTES / 3) {
		const bytes = new TextEncoder().encode(text).byteLength
		if (bytes > MAX_DOCUMENT_BYTES)
			throw new RangeError(`pluxel.yaml is ${bytes} UTF-8 bytes; limit is ${MAX_DOCUMENT_BYTES}`)
	}
	let syntax: ReturnType<typeof deploymentSyntax> | undefined
	const locate = (path: readonly (string | number)[]) =>
		locateDeploymentField((syntax ??= deploymentSyntax(text)), path)
	let path: (string | number)[] = []
	let keyLocation = false
	let stage: 'yaml' | 'deployment' = 'yaml'
	function assertFields(
		value: unknown,
		label: string,
		fields: readonly string[],
	): asserts value is Fields {
		try {
			assertDataObject(value, label, fields)
		} catch (error) {
			if (isDeploymentMapping(value)) {
				const field = Object.keys(value).find((key) => !fields.includes(key))
				if (field !== undefined) {
					path = [...path, field]
					keyLocation = true
				}
			}
			throw error
		}
	}
	function validateInventory(rows: unknown) {
		path = ['vaultInventory']
		if (!Array.isArray(rows)) throw new TypeError('vaultInventory must be a sequence')
		const scopes = new Set<string>()
		for (const [index, row] of rows.entries()) {
			const prefix = ['vaultInventory', index]
			path = prefix
			assertFields(row, 'Vault inventory record', [
				'owner',
				'namespace',
				'observedAt',
				'kv',
				'blobs',
			])
			path = [...prefix, 'owner']
			if (typeof row.owner !== 'string')
				throw new TypeError('Vault inventory requires a node reference')
			address(row.owner)
			if ('namespace' in row) {
				path = [...prefix, 'namespace']
				if (typeof row.namespace !== 'string')
					throw new TypeError('Invalid Vault inventory namespace')
				validateVaultKey(row.namespace)
			}
			const id = JSON.stringify([row.owner, row.namespace])
			if (scopes.has(id)) throw new TypeError('Duplicate Vault inventory scope')
			scopes.add(id)
			path = [...prefix, 'observedAt']
			if (
				typeof row.observedAt !== 'string' ||
				!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(row.observedAt) ||
				!Number.isFinite(Date.parse(row.observedAt))
			)
				throw new TypeError('Vault inventory observedAt must be an ISO timestamp with a timezone')
			path = prefix
			if (!('kv' in row || 'blobs' in row))
				throw new TypeError('Vault inventory must list KV or blobs')
			for (const category of ['kv', 'blobs'] as const) {
				if (!(category in row)) continue
				path = [...prefix, category]
				const names = row[category]
				if (!Array.isArray(names)) throw new TypeError('Vault inventory names must be a sequence')
				const unique = new Set<string>()
				path = [...prefix, category, 0]
				for (const [offset, name] of names.entries()) {
					path[3] = offset
					if (typeof name !== 'string') throw new TypeError('Vault inventory names must be strings')
					validateVaultKey(name)
					if (unique.has(name)) throw new TypeError('Duplicate Vault inventory name')
					unique.add(name)
				}
			}
		}
	}
	try {
		const input = loadDeploymentYaml(text)
		stage = 'deployment'
		assertFields(input, 'deployment document', [
			'version',
			'pluginNodes',
			'policy',
			'vaultInventory',
		])
		if (input.version !== 1) {
			path = ['version']
			throw new TypeError('Expected deployment document version 1')
		}
		const records: PluginConfigRecordSnapshot[] = []
		const autoStart = [],
			forks = [],
			dependencyOverrides = []
		if ('pluginNodes' in input) {
			path = ['pluginNodes']
			assertDataObject(input.pluginNodes, 'pluginNodes')
			for (const [ref, entry] of Object.entries(input.pluginNodes)) {
				path = ['pluginNodes', ref]
				keyLocation = true
				const node = address(ref)
				keyLocation = false
				assertFields(entry, ref, ['deploy', 'autoStart', 'dependencyOverrides', 'config'])
				if ('autoStart' in entry) {
					path = ['pluginNodes', ref, 'autoStart']
					if (typeof entry.autoStart !== 'boolean')
						throw new TypeError('autoStart requires a boolean')
					autoStart.push({ node, autoStart: entry.autoStart })
				}
				if ('deploy' in entry) {
					path = ['pluginNodes', ref, 'deploy']
					if (node.variant !== 'fork' || typeof entry.deploy !== 'boolean')
						throw new TypeError('deploy requires a fork and a boolean')
					forks.push({ node, deploy: entry.deploy })
				}
				if ('dependencyOverrides' in entry) {
					path = ['pluginNodes', ref, 'dependencyOverrides']
					assertDataObject(entry.dependencyOverrides, 'dependencyOverrides')
					for (const [req, provider] of Object.entries(entry.dependencyOverrides)) {
						path = ['pluginNodes', ref, 'dependencyOverrides', req]
						if (provider !== null && typeof provider !== 'string')
							throw new TypeError('Expected provider reference or null')
						dependencyOverrides.push({
							consumerAddress: node,
							requirementAddress: definition(req),
							providerAddress: typeof provider === 'string' ? address(provider) : null,
						})
					}
				}
				if ('config' in entry) {
					path = ['pluginNodes', ref, 'config']
					records.push({ owner: node, config: snapshotConfigInput(entry.config) })
				}
			}
		}
		path = ['policy']
		const globals: Fields = {}
		if ('policy' in input) {
			assertFields(input.policy, 'policy', HOST_GLOBAL_POLICY_FIELDS)
			Object.assign(globals, input.policy)
			if ('providerDefaults' in globals) {
				path = ['policy', 'providerDefaults']
				assertDataObject(globals.providerDefaults, 'providerDefaults')
				globals.providerDefaults = Object.entries(globals.providerDefaults).map(
					([token, provider]) => {
						path = ['policy', 'providerDefaults', token]
						if (typeof provider !== 'string')
							throw new TypeError('Expected provider node reference')
						return { token: definition(token), provider: address(provider) }
					},
				)
			}
		}
		path = ['policy']
		let policy: HostPolicyInput
		try {
			policy = canonicalHostPolicyInput(
				{ ...globals, autoStart, forks, dependencyOverrides } as HostPolicyInput,
				false,
			)
		} catch (error) {
			// Recheck individual global fields only on failure, without depending on a validator's message.
			for (const [field, value] of Object.entries(globals)) {
				path = ['policy', field]
				canonicalHostPolicyInput({ [field]: value }, false)
			}
			path = ['policy']
			throw error
		}
		path = ['vaultInventory']
		if ('vaultInventory' in input) validateInventory(input.vaultInventory)
		const tree = input as DocumentTree
		return { tree, records, policy, vaultInventory: tree.vaultInventory, locate }
	} catch (cause) {
		let position: SourceLocation | undefined
		const mark = cause instanceof YAMLException ? cause.mark : undefined
		try {
			if (mark) {
				position = { line: mark.line + 1, column: mark.column + 1 }
				path = deploymentPathAt((syntax ??= deploymentSyntax(text)), mark.position)
			} else {
				if (cause instanceof YamlValueError) path = cause.path

				position = locateDeploymentField((syntax ??= deploymentSyntax(text)), path, keyLocation)
			}
		} catch (syntaxError) {
			const fallback = syntaxError instanceof YAMLParseError ? syntaxError.linePos?.[0] : undefined
			if (!position && fallback) position = { line: fallback.line, column: fallback.col }
		}
		const reason =
			cause instanceof YAMLException
				? cause.reason
				: cause instanceof Error
					? cause.message
					: String(cause)
		throw new DeploymentDocumentError(stage, path, position, reason, cause)
	}
}

function replaceConfig(
	tree: DocumentTree,
	owner: PluginNodeAddress,
	config: Readonly<Fields> | null,
): DocumentTree {
	const ref = formatPluginNodeReference(owner)
	const nodes = { ...tree.pluginNodes },
		entry = { ...nodes[ref] }
	if (config === null) delete entry.config
	else entry.config = config
	if (Object.keys(entry).length > 0) nodes[ref] = entry
	else delete nodes[ref]
	return { ...tree, pluginNodes: nodes }
}

function replacePolicy(tree: DocumentTree, input: HostPolicyInput): DocumentTree {
	const nodes: NodeFields = Object.create(null)
	for (const [ref, entry] of Object.entries(tree.pluginNodes ?? {})) {
		const retained: Fields = {}
		if ('config' in entry) retained.config = entry.config
		if (
			isDeploymentMapping(entry.dependencyOverrides) &&
			Object.keys(entry.dependencyOverrides).length === 0
		)
			retained.dependencyOverrides = Object.create(null)
		if (Object.keys(retained).length > 0 || Object.keys(entry).length === 0) nodes[ref] = retained
	}
	const at = (node: PluginNodeAddress) => (nodes[formatPluginNodeReference(node)] ??= {})
	for (const { node, autoStart } of input.autoStart ?? []) at(node).autoStart = autoStart
	for (const { node, deploy } of input.forks ?? []) at(node).deploy = deploy
	for (const {
		consumerAddress,
		requirementAddress,
		providerAddress,
	} of input.dependencyOverrides ?? []) {
		const target = at(consumerAddress)
		const overrides = (target.dependencyOverrides ??= Object.create(null)) as Fields
		overrides[formatPluginDefinitionReference(requirementAddress)] =
			providerAddress && formatPluginNodeReference(providerAddress)
	}
	const policy: Fields = {}
	for (const key of HOST_GLOBAL_POLICY_FIELDS) {
		if (key === 'providerDefaults') {
			if (input.providerDefaults)
				policy[key] = Object.fromEntries(
					input.providerDefaults.map(({ token, provider }) => [
						formatPluginDefinitionReference(token),
						formatPluginNodeReference(provider),
					]),
				)
		} else if (input[key] !== undefined) policy[key] = input[key]
	}
	const next = { ...tree }
	if (Object.keys(nodes).length > 0 || tree.pluginNodes) next.pluginNodes = nodes
	if (Object.keys(policy).length > 0 || (tree.policy && Object.keys(tree.policy).length === 0))
		next.policy = policy
	else delete next.policy
	return next
}

export const DEPLOYMENT_FILENAME = 'pluxel.yaml'
const empty = 'version: 1\n'
type ReadDocument = DeploymentDocument & { text: string | undefined }
export class DeploymentFile {
	private readonly ready: Promise<void>
	private accepted?: ReadDocument
	observation: DeploymentObservation = { state: 'session' }
	constructor(readonly storage: HostDocumentStorage) {
		this.ready = storage.getText(DEPLOYMENT_FILENAME).then((text) => {
			const data = { ...parseDeploymentDocument(text ?? empty), text }
			return this.confirm(data)
		})
	}
	async loaded() {
		await this.ready
		return this.accepted!
	}
	confirm(doc: ReadDocument) {
		this.accepted = doc
		this.observation = { state: 'confirmed', revision: hash(doc.text) }
	}
	reject(error: unknown) {
		this.observation = {
			...this.observation,
			state: 'rejected',
			error: error instanceof Error ? error.message : String(error),
		}
	}
	async readExternal(explicit = false) {
		const text = await this.storage.getText(DEPLOYMENT_FILENAME)
		if (text === this.accepted?.text) {
			if (this.observation.state !== 'confirmed') this.confirm(this.accepted!)
			return undefined
		}
		this.observation = { state: 'unknown', revision: hash(text) }
		const doc = { ...parseDeploymentDocument(text ?? empty), text }
		if (!explicit && !configValueEqual(doc.policy, this.accepted!.policy)) {
			this.observation = { state: 'pending-policy', revision: hash(text) }
			return undefined
		}
		return doc
	}
	private async commit(next: DocumentTree, ref?: string) {
		const before = this.accepted!
		if ((await this.storage.getText(DEPLOYMENT_FILENAME)) !== before.text)
			throw new DeploymentRevisionConflict()
		await Promise.all([
			prepareConfigValue(ref ? before.tree.pluginNodes?.[ref] : before.tree),
			prepareConfigValue(next),
		])
		const source = before.text ?? empty
		let text: string
		const span =
			ref && before.tree.pluginNodes?.[ref] && next.pluginNodes?.[ref]
				? deploymentNodeRange(source, ref)
				: undefined
		if (span && ref) {
			const [start, end] = span
			const segment = source.slice(start, end)
			const edited = await editDeploymentText(
				segment,
				{ [ref]: before.tree.pluginNodes![ref] },
				{ [ref]: next.pluginNodes![ref] },
			)
			text = source.slice(0, start) + edited + source.slice(end)
		} else text = await editDeploymentText(source, before.tree, next)
		const parsed = parseDeploymentDocument(text)
		await prepareConfigValue(parsed.tree)
		if (!configValueEqual(parsed.tree, next))
			throw new Error('YAML edit changed unrelated input; original file preserved')
		if (text === before.text) return
		if ((await this.storage.getText(DEPLOYMENT_FILENAME)) !== before.text)
			throw new DeploymentRevisionConflict()
		try {
			await this.storage.put(DEPLOYMENT_FILENAME, text)
		} catch (error) {
			this.observation = { state: 'unknown', revision: hash(before.text) }
			throw error
		}
		this.confirm({ ...parsed, text })
	}
	async writeConfig(owner: PluginNodeAddress, config: Readonly<Fields> | null) {
		await this.commit(
			replaceConfig(this.accepted!.tree, owner, config),
			formatPluginNodeReference(owner),
		)
	}
	async writePolicy(policy: HostPolicyInput, initial?: PluginConfigRecordSnapshot) {
		const tree = replacePolicy(this.accepted!.tree, policy)
		await this.commit(initial ? replaceConfig(tree, initial.owner, initial.config) : tree)
	}
	async writeInventory(inventory: readonly VaultInventoryRecord[]) {
		const previous = this.accepted!.tree.vaultInventory
		if (
			previous?.length === inventory.length &&
			previous.every((row, i) => {
				const next = inventory[i]!
				return (
					row.owner === next.owner &&
					row.namespace === next.namespace &&
					configValueEqual(row.kv, next.kv) &&
					configValueEqual(row.blobs, next.blobs)
				)
			})
		) {
			if ((await this.storage.getText(DEPLOYMENT_FILENAME)) !== this.accepted!.text)
				throw new DeploymentRevisionConflict()
			return
		}
		await this.commit({ ...this.accepted!.tree, vaultInventory: inventory })
	}
}
