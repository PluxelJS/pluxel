import { DeploymentEditError, DeploymentRevisionConflict } from './document-storage'
import {
	formatPluginDefinitionReference,
	formatPluginNodeReference,
	parsePluginDefinitionReference,
	parsePluginNodeReference,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import type { HostDocumentStorage } from '@pluxel/core/host'
import { configValueEqual, prepareConfigValue, sha256Hex } from '@pluxel/core/internal'
import type { PluginConfigRecordSnapshot } from '@pluxel/core/services'
import { YAMLException } from 'js-yaml'
import { YAMLParseError } from 'yaml'
import { assertDataObject, snapshotConfigInput } from './config-records'
import {
	deploymentPathAt,
	deploymentSyntax,
	editDeploymentNodeText,
	editDeploymentText,
	locateDeploymentField,
} from './deployment-edit'
import {
	dumpDeploymentYaml,
	isDeploymentMapping,
	loadDeploymentYaml,
	YamlDocumentSizeError,
	YamlValueError,
} from './deployment-yaml'
import { HOST_GLOBAL_POLICY_FIELDS, type HostPolicyInput } from './policy'
import { canonicalHostPolicyInput } from './policy-input'
import { hostPolicyInputEqual } from './policy-equality'

type Fields = Record<string, unknown>
type NodeFields = Record<string, Fields>
type DocumentTree = {
	version: 1
	pluginNodes?: NodeFields
	policy?: Fields
}
export type DeploymentObservation = Readonly<{
	state: 'session' | 'confirmed' | 'pending-policy' | 'rejected' | 'unknown'
	revision?: string
	error?: string
}>
type SourceLocation = { line: number; column: number; locatedPath?: readonly (string | number)[] }
export type DeploymentDocument = {
	tree: DocumentTree
	records: readonly PluginConfigRecordSnapshot[]
	policy: HostPolicyInput
	locate(path: readonly (string | number)[], keyLocation?: boolean): SourceLocation | undefined
	edit(next: DocumentTree, ref?: string): Promise<DeploymentDocument & { text: string }>
}

export function parseDeploymentNodeReference(ref: string): PluginNodeAddress {
	const owner = parsePluginNodeReference(ref)
	if (formatPluginNodeReference(owner) !== ref)
		throw new TypeError(`Noncanonical node reference: ${ref}`)
	return owner
}
export function parseDeploymentDefinitionReference(ref: string): PluginDefinitionAddress {
	const owner = parsePluginDefinitionReference(ref)
	if (formatPluginDefinitionReference(owner) !== ref)
		throw new TypeError(`Noncanonical definition reference: ${ref}`)
	return owner
}

export class DeploymentDocumentError extends Error {
	override readonly name = 'DeploymentDocumentError'
	readonly code = 'invalid_deployment_document'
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
	let syntax: ReturnType<typeof deploymentSyntax> | undefined
	const getSyntax = () => (syntax ??= deploymentSyntax(text))
	const locate = (path: readonly (string | number)[], keyLocation = false) =>
		locateDeploymentField(getSyntax(), path, keyLocation)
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
	try {
		const input = loadDeploymentYaml(text, true)
		stage = 'deployment'
		assertFields(input, 'deployment document', ['version', 'pluginNodes', 'policy'])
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
				const node = parseDeploymentNodeReference(ref)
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
							consumer: node,
							token: parseDeploymentDefinitionReference(req),
							provider:
								typeof provider === 'string' ? parseDeploymentNodeReference(provider) : null,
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
						return {
							token: parseDeploymentDefinitionReference(token),
							provider: parseDeploymentNodeReference(provider),
						}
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
		const tree = input as DocumentTree
		return {
			tree,
			records,
			policy,
			locate,
			edit: (next, ref) =>
				editDeploymentDocument(getSyntax, tree, next, ref, syntax ? undefined : text),
		}
	} catch (cause) {
		if (cause instanceof YamlDocumentSizeError) throw cause
		let position: SourceLocation | undefined
		const mark = cause instanceof YAMLException ? cause.mark : undefined
		try {
			if (mark) {
				position = { line: mark.line + 1, column: mark.column + 1 }
				path = deploymentPathAt(getSyntax(), mark.position)
			} else {
				if (cause instanceof YamlValueError) path = cause.path

				position = locate(path, keyLocation)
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

/** Replace only saved config values, retaining the policy and unrelated node entries. */
export function replaceDeploymentConfigs(
	tree: DocumentTree,
	changes: readonly ConfigWrite[],
): DocumentTree {
	const nodes = { ...tree.pluginNodes }
	for (const { owner, config } of changes) {
		const ref = formatPluginNodeReference(owner)
		const entry = { ...nodes[ref] }
		if (config === null) {
			if (!Object.hasOwn(entry, 'config')) continue
			delete entry.config
		} else entry.config = config
		if (Object.keys(entry).length > 0) nodes[ref] = entry
		else delete nodes[ref]
	}
	return tree.pluginNodes || Object.keys(nodes).length > 0 ? { ...tree, pluginNodes: nodes } : tree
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
	for (const { consumer, token, provider } of input.dependencyOverrides ?? []) {
		const target = at(consumer)
		const overrides = (target.dependencyOverrides ??= Object.create(null)) as Fields
		overrides[formatPluginDefinitionReference(token)] =
			provider && formatPluginNodeReference(provider)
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
export const emptyDeploymentText = 'version: 1\n'
type ReadDocument = DeploymentDocument & { readonly text: string | undefined }
type ConfigWrite = Readonly<{
	owner: PluginNodeAddress
	config: Readonly<Fields> | null
}>

async function editDeploymentDocument(
	getSyntax: () => ReturnType<typeof deploymentSyntax>,
	before: DocumentTree,
	next: DocumentTree,
	ref?: string,
	unindexedText?: string,
): Promise<DeploymentDocument & { text: string }> {
	await Promise.all([prepareConfigValue(before), prepareConfigValue(next)])
	async function verify(text: string): Promise<DeploymentDocument & { text: string }> {
		const parsed = parseDeploymentDocument(text)
		await prepareConfigValue(parsed.tree)
		if (!configValueEqual(parsed.tree, next))
			throw new Error('YAML edit changed unrelated input; original file preserved')
		return { ...parsed, text }
	}
	if (unindexedText === emptyDeploymentText && next.version === 1) {
		const { version: _version, ...additions } = next
		const content =
			Object.keys(additions).length > 0 ? (await dumpDeploymentYaml(additions)) + '\n' : ''
		return verify(emptyDeploymentText + content)
	}
	if (unindexedText !== undefined && ref && before.pluginNodes?.[ref] && next.pluginNodes?.[ref]) {
		try {
			const edited = await editDeploymentNodeText(
				unindexedText,
				ref,
				before.pluginNodes[ref],
				next.pluginNodes[ref],
				Object.keys(before.pluginNodes).length > 1,
			)
			if (edited !== undefined) return await verify(edited)
		} catch {
			// A fragment may depend on its surrounding layout, or next may also change policy.
		}
	}
	const syntax = getSyntax()
	try {
		return await verify(await editDeploymentText(syntax, before, next))
	} catch (error) {
		if (!ref || !next.pluginNodes?.[ref]) throw error
		return verify(await editDeploymentText(syntax, before, next, ref))
	}
}

function deploymentRevisionHash(text: string | undefined): string {
	return sha256Hex(text === undefined ? 'u:' : `s:${text}`)
}

export class DeploymentFile {
	private readonly ready: Promise<void>
	private accepted?: ReadDocument & { readonly revision: string }
	observation: DeploymentObservation = { state: 'session' }
	constructor(readonly storage: HostDocumentStorage) {
		this.ready = storage.getText(DEPLOYMENT_FILENAME).then((text) => {
			const data = { ...parseDeploymentDocument(text ?? emptyDeploymentText), text }
			return this.confirm(data)
		})
	}
	async loaded(): Promise<ReadDocument & { readonly revision: string }> {
		await this.ready
		return this.accepted!
	}
	confirm(doc: ReadDocument): void {
		const revision =
			this.accepted && this.accepted.text === doc.text
				? this.accepted.revision
				: deploymentRevisionHash(doc.text)
		this.accepted = { ...doc, revision }
		this.observation = { state: 'confirmed', revision }
	}
	reject(error: unknown): void {
		this.observation = {
			...this.observation,
			state: 'rejected',
			error: error instanceof Error ? error.message : String(error),
		}
	}
	async readExternal(
		explicit = false,
		expectedRevision?: string,
	): Promise<ReadDocument | undefined> {
		const text = await this.storage.getText(DEPLOYMENT_FILENAME)
		const accepted = this.accepted!
		if (text === accepted.text) {
			if (this.observation.state !== 'confirmed') this.confirm(accepted)
			if (expectedRevision !== undefined && expectedRevision !== accepted.revision)
				throw new DeploymentRevisionConflict(accepted.revision)
			return undefined
		}
		const revision = deploymentRevisionHash(text)
		this.observation = { state: 'unknown', revision }
		const doc = { ...parseDeploymentDocument(text ?? emptyDeploymentText), text }
		const policyChanged = !hostPolicyInputEqual(doc.policy, this.accepted!.policy)
		if (policyChanged) this.observation = { state: 'pending-policy', revision }
		if (expectedRevision !== undefined && expectedRevision !== revision)
			throw new DeploymentRevisionConflict(revision)
		return !explicit && policyChanged ? undefined : doc
	}
	async previewPendingDeployment(): Promise<
		{ document: DeploymentDocument; revision: string } | undefined
	> {
		const text = await this.storage.getText(DEPLOYMENT_FILENAME)
		if (text === this.accepted?.text) return undefined
		const document = parseDeploymentDocument(text ?? emptyDeploymentText)
		return hostPolicyInputEqual(document.policy, this.accepted!.policy)
			? undefined
			: { document, revision: deploymentRevisionHash(text) }
	}
	async assertCurrent(document: ReadDocument): Promise<void> {
		const current = await this.storage.getText(DEPLOYMENT_FILENAME)
		if (current === document.text) return
		const revision = deploymentRevisionHash(current)
		this.observation = { state: 'unknown', revision }
		throw new DeploymentRevisionConflict(revision)
	}
	private async commit(next: DocumentTree, ref?: string) {
		const before = this.accepted!
		let draft: ReadDocument
		try {
			await this.assertCurrent(before)
			draft = await before.edit(next, ref)
			if (draft.text === before.text) return
			await this.assertCurrent(before)
		} catch (error) {
			if (error instanceof DeploymentRevisionConflict) throw error
			throw new DeploymentEditError(
				error instanceof Error ? error.message : 'Could not prepare deployment edit',
				{ cause: error },
			)
		}
		try {
			await this.storage.put(DEPLOYMENT_FILENAME, draft.text!)
		} catch (error) {
			this.observation = { state: 'unknown', revision: before.revision }
			throw error
		}
		this.confirm(draft)
	}
	async writeConfig(owner: PluginNodeAddress, config: Readonly<Fields> | null): Promise<void> {
		await this.commit(
			replaceDeploymentConfigs(this.accepted!.tree, [{ owner, config }]),
			formatPluginNodeReference(owner),
		)
	}
	async writePolicy(policy: HostPolicyInput, edit?: ConfigWrite): Promise<void> {
		const tree = replacePolicy(this.accepted!.tree, policy)
		await this.commit(edit ? replaceDeploymentConfigs(tree, [edit]) : tree)
	}
}
