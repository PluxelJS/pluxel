import { link, lstat, open, realpath, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { diff } from 'node:util'
import {
	formatPluginDefinitionReference,
	formatPluginNodeReference,
	parsePluginDefinitionAddress,
	parsePluginNodeAddress,
	parsePluginNodeReference,
	type PluginConfigChange,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import { configValueEqual, exposeConfigRecord, prepareConfigValue } from '@pluxel/core/internal'
import { assertDataObject, changeConfigInput } from './config-records'
import {
	emptyDeploymentText,
	parseDeploymentDocument,
	parseDeploymentDefinitionReference,
	parseDeploymentNodeReference,
	replaceDeploymentConfigs,
	type DeploymentDocument,
} from './deployment-document'
import { readDeploymentText } from './deployment-text'
import { DeploymentRevisionConflict } from './document-storage'
import type { DeploymentValidationOptions } from './validate-deployment'

export { DeploymentRevisionConflict } from './document-storage'
export { DeploymentDocumentError } from './deployment-document'

type SavedInput = Readonly<Record<string, unknown>>
type Location = Readonly<{ line: number; column: number }>

export type DeploymentConfigNode = Readonly<{
	address: PluginNodeAddress
	reference: string
	/** Saved input only. A policy-only YAML entry has no config and returns null. */
	managedInput: SavedInput | null
	/** One-based line and column of the YAML node's key. */
	location: Location
	/** Exact location of a value, relative to this node's config. Missing paths return undefined. */
	locate(path: readonly (string | number)[]): Location | undefined
}>

export type DeploymentFileSnapshot = Readonly<{
	/** Absolute physical path, with existing symlinks resolved. */
	file: string
	/** The original UTF-8 text, or undefined for a new file. */
	text: string | undefined
	/** Saved default and fork nodes in YAML order, including policy-only entries. */
	nodes: readonly DeploymentConfigNode[]
	nodesFor(definition: string | PluginDefinitionAddress): readonly DeploymentConfigNode[]
}>

export type DeploymentConfigPatch = PluginConfigChange<SavedInput> &
	Readonly<{ node: string | PluginNodeAddress }>

export type DeploymentConfigDraftOptions = Pick<DeploymentValidationOptions, 'root' | 'env'> &
	Readonly<{ application: string }>

export type DeploymentConfigDraft = Readonly<{
	file: string
	/** Complete candidate text, suitable for validateDeploymentFile. */
	text: string
	/** Changed YAML lines with their original (-) or candidate (+) line numbers. */
	diff: string
}>

const documents = new WeakMap<DeploymentFileSnapshot, DeploymentDocument>()
const drafts = new WeakMap<DeploymentConfigDraft, DeploymentFileSnapshot>()
const writes = new Map<string, Promise<void>>()

function hasCode(error: unknown, code: string): boolean {
	return typeof error === 'object' && error !== null && 'code' in error && error.code === code
}

async function physicalFile(file: string): Promise<string> {
	const path = resolve(file)
	try {
		return await realpath(path)
	} catch (error) {
		if (!hasCode(error, 'ENOENT')) throw error
		return join(await realpath(dirname(path)), basename(path))
	}
}

async function storedFile(file: string) {
	const stat = await lstat(file).catch((error: unknown): undefined => {
		if (!hasCode(error, 'ENOENT')) throw error
		return undefined
	})
	if (!stat) return undefined
	if (!stat.isFile()) throw new TypeError(`Expected a regular deployment file at ${file}`)
	return { text: await readDeploymentText(file), mode: stat.mode & 0o777 }
}

/** Read a deployment document once. Querying it loads no application or plugin code. */
export async function readDeploymentFile(file: string): Promise<DeploymentFileSnapshot> {
	const path = await physicalFile(file)
	const stored = await storedFile(path)
	const document = parseDeploymentDocument(stored?.text ?? emptyDeploymentText)
	const records = new Map(
		document.records.map((record) => [formatPluginNodeReference(record.owner), record]),
	)
	const nodes = Object.keys(document.tree.pluginNodes ?? {}).map((reference) => {
		const record = records.get(reference)
		const nodePath = ['pluginNodes', reference]
		return Object.freeze({
			address: record?.owner ?? parsePluginNodeReference(reference),
			reference,
			get managedInput() {
				return record ? exposeConfigRecord(record.config) : null
			},
			get location() {
				return document.locate(nodePath, true)!
			},
			locate(configPath: readonly (string | number)[]) {
				if (!record) return undefined
				const found = document.locate([...nodePath, 'config', ...configPath])
				return found?.locatedPath ? undefined : found
			},
		})
	})
	const byDefinition = Map.groupBy(nodes, ({ address }) =>
		formatPluginDefinitionReference(address.definition),
	)
	for (const entries of byDefinition.values()) Object.freeze(entries)
	const snapshot: DeploymentFileSnapshot = Object.freeze({
		file: path,
		text: stored?.text,
		nodes: Object.freeze(nodes),
		nodesFor(definition: string | PluginDefinitionAddress) {
			const address =
				typeof definition === 'string'
					? parseDeploymentDefinitionReference(definition)
					: parsePluginDefinitionAddress(definition)
			return byDefinition.get(formatPluginDefinitionReference(address)) ?? []
		},
	})
	documents.set(snapshot, document)
	return snapshot
}

/** Apply set/remove in call order in memory. A batch writes only when passed to writeDeploymentFile. */
export async function patchDeploymentConfig(
	snapshot: DeploymentFileSnapshot,
	changes: readonly DeploymentConfigPatch[],
	options?: DeploymentConfigDraftOptions,
): Promise<DeploymentConfigDraft> {
	const validation = options && { ...options, env: options.env && { ...options.env } }
	const document = documents.get(snapshot)
	if (!document) throw new TypeError('Expected a snapshot returned by readDeploymentFile')
	if (!Array.isArray(changes)) throw new TypeError('Deployment config patches must be an array')
	const changed = new Map<string, { owner: PluginNodeAddress; config: SavedInput | null }>()
	for (const [index, entry] of changes.entries()) {
		assertDataObject(entry, `deployment config patch [${index}]`, ['node', 'set', 'remove'])
		const { node, ...change } = entry
		const owner =
			typeof node === 'string' ? parseDeploymentNodeReference(node) : parsePluginNodeAddress(node)
		const ref = formatPluginNodeReference(owner)
		const previous = changed.get(ref)
		const saved = previous
			? previous.config
			: ((document.tree.pluginNodes?.[ref]?.config as SavedInput | undefined) ?? null)
		try {
			changed.set(ref, { owner, config: changeConfigInput(saved, change) })
		} catch (cause) {
			const reason = cause instanceof Error ? cause.message : String(cause)
			throw new TypeError(`Invalid config patch [${index}] for ${ref}: ${reason}`, { cause })
		}
	}
	const initial = snapshot.text ?? emptyDeploymentText
	let text = initial
	if (changed.size > 0) {
		const next = replaceDeploymentConfigs(document.tree, [...changed.values()])
		const unchanged = [...changed].every(([ref, { config }]) =>
			configValueEqual(document.tree.pluginNodes?.[ref]?.config ?? null, config),
		)
		if (unchanged) {
			// Preserve deferred attachment and collection-key checks when reusing the original YAML.
			await Promise.all([prepareConfigValue(document.tree), prepareConfigValue(next)])
		} else {
			const onlyNode = changed.size === 1 ? changed.keys().next().value : undefined
			const edited = await document.edit(next, onlyNode)
			text = edited.text
		}
	}
	if (validation) {
		const [{ validateDeploymentText }, { InputBindingError }] = await Promise.all([
			import('./validate-deployment'),
			import('./bindings'),
		])
		const report = await validateDeploymentText({ ...validation, file: snapshot.file, text })
		for (const node of report.nodes) {
			if (node.status !== 'invalid') continue
			const issue = node.issues.find(({ code }) => code === 'secret_in_plaintext_config')
			if (issue)
				throw new InputBindingError(
					'secret_in_plaintext_config',
					issue.message,
					issue.path.map(String),
				)
		}
	}
	let preview: string | undefined
	const draft = Object.freeze({
		file: snapshot.file,
		text,
		get diff() {
			return (preview ??= text === initial ? '' : changedLines(snapshot.text ?? '', text))
		},
	})
	drafts.set(draft, snapshot)
	return draft
}

function changedLines(original: string, candidate: string): string {
	const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? []
	let before = 1,
		after = 1
	const output: string[] = []
	for (const [operation, line] of diff(lines(original), lines(candidate))) {
		if (operation === 1) output.push(`-${before} ${line.replace(/\r?\n$/, '')}`)
		if (operation === -1) output.push(`+${after} ${line.replace(/\r?\n$/, '')}`)
		if (operation !== -1) before++
		if (operation !== 1) after++
	}
	return output.join('\n')
}

async function commit(draft: DeploymentConfigDraft, snapshot: DeploymentFileSnapshot) {
	const file = snapshot.file
	const original = snapshot.text
	const current = await storedFile(file)
	if (current?.text === draft.text) return
	if (current?.text !== original) throw new DeploymentRevisionConflict()
	if (draft.text === (original ?? emptyDeploymentText)) return

	// The exclusive staging name also arbitrates independent SDK processes. Keep ownership
	// through the baseline check and publish. A successful rename releases it atomically.
	const temporary = join(dirname(file), `.${basename(file)}.pluxel-pending`)
	let created = false
	try {
		{
			await using handle = await open(temporary, 'wx', 0o600).catch((cause: unknown) => {
				if (!hasCode(cause, 'EEXIST')) throw cause
				throw new DeploymentRevisionConflict(
					undefined,
					`A deployment write is pending at ${temporary}. Read the deployment again after the writer finishes. If it was interrupted, inspect and remove the pending file after all writers have stopped.`,
					{ cause },
				)
			})
			created = true
			await handle.writeFile(draft.text)
			if (current) await handle.chmod(current.mode)
		}
		if (!current) {
			try {
				// Publish a fully written new file only if its destination is still absent.
				await link(temporary, file)
			} catch (error) {
				if (hasCode(error, 'EEXIST')) throw new DeploymentRevisionConflict()
				throw error
			}
		} else {
			const checked = await storedFile(file)
			if (checked?.text !== original) throw new DeploymentRevisionConflict()
			await rename(temporary, file)
			created = false
		}
	} catch (error) {
		if (created) {
			await unlink(temporary).catch(() => {})
		}
		throw error
	}
	if (created) {
		await unlink(temporary).catch((cause: unknown) => {
			if (!hasCode(cause, 'ENOENT')) throw cause
		})
	}
}

/** Publish one whole draft against its baseline. Competing SDK processes can report revision_conflict. */
export async function writeDeploymentFile(draft: DeploymentConfigDraft): Promise<void> {
	const snapshot = drafts.get(draft)
	if (!snapshot) throw new TypeError('Expected a draft returned by patchDeploymentConfig')
	const file = snapshot.file
	const previous = writes.get(file) ?? Promise.resolve()
	const pending = previous.then(
		() => commit(draft, snapshot),
		() => commit(draft, snapshot),
	)
	writes.set(file, pending)
	try {
		await pending
	} finally {
		if (writes.get(file) === pending) writes.delete(file)
	}
}
