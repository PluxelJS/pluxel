import { open, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
	formatPluginNodeReference,
	parsePluginNodeReference,
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
} from '@pluxel/core'
import { consumePluginDefinitionCandidate, MAX_DOCUMENT_BYTES } from '@pluxel/core/internal'
import { validateConfigRecord } from '@pluxel/core/services'
import { InputBindingError } from './bindings'
import { createPluginCatalogSnapshot } from './catalog'
import { composeConfigInput } from './config-records'
import {
	DeploymentDocumentError,
	parseDeploymentDocument,
	type DeploymentDocument,
} from './deployment-document'
import { validateInputBindingCandidates } from './input-binding-contract'
import { createNativeSourceLoader } from './native-source-loader'
import { readModuleDeployment, resolveHostApplication } from './node-application'
import { discoverPluginSources } from './source-discovery'

type ValidationIssue = Readonly<{
	stage: 'schema'
	path: readonly (string | number)[]
	message: string
	line?: number
	column?: number
}>
type NodeValidation =
	| { node: string; status: 'valid' }
	| { node: string; status: 'unverified'; reason: string }
	| { node: string; status: 'invalid'; issues: ValidationIssue[] }

/** Validate deployment input without constructing a Host, starting plugins or opening a Vault. */
export async function validateDeploymentFile(options: {
	file: string
	root: string
	application?: string
	env?: Readonly<Record<string, string | undefined>>
}) {
	const root = resolve(options.root)
	const file = resolve(root, options.file)
	await using handle = await open(file, 'r')
	const stat = await handle.stat()
	let document: DeploymentDocument
	try {
		if (stat.size > MAX_DOCUMENT_BYTES)
			throw new DeploymentDocumentError(
				'deployment',
				[],
				undefined,
				`Document is ${stat.size} UTF-8 bytes; limit is ${MAX_DOCUMENT_BYTES}`,
			)
		document = parseDeploymentDocument(await handle.readFile('utf8'))
	} catch (error) {
		if (!(error instanceof DeploymentDocumentError)) throw error
		const node = error.path[0] === 'pluginNodes' ? error.path[1] : undefined
		return {
			file,
			document: {
				status: 'invalid' as const,
				issue: {
					stage: error.stage,
					path: error.path,
					node,
					...error.location,
					message: error.reason,
				},
			},
			nodes: [] as NodeValidation[],
		}
	}
	const structure = { status: 'valid' as const }
	const fileOwners = Object.keys(document.tree.pluginNodes ?? {}).map(parsePluginNodeReference)
	const unverified = (reason: string) => ({
		file,
		document: structure,
		nodes: fileOwners.map((owner): NodeValidation => ({
			node: formatPluginNodeReference(owner),
			status: 'unverified',
			reason,
		})),
	})
	if (!options.application)
		return unverified('Application schemas and deployment bindings were not supplied')
	const entry = await realpath(resolve(root, options.application))
	const loader = await createNativeSourceLoader({ root })
	try {
		const factory = await loader.loadApplication(entry)
		const application = await resolveHostApplication(factory, {
			root,
			mode: 'production',
			env: options.env ?? {},
			bindings: {},
			deployment: await readModuleDeployment(entry),
		})
		const plugins = new Set(application.plugins)
		for (const path of await discoverPluginSources({ root, sources: application.sources })) {
			for (const plugin of await loader.load(path)) plugins.add(plugin)
		}
		await validateInputBindingCandidates([...plugins], application)
		const catalog = createPluginCatalogSnapshot(
			0,
			[...plugins].map((plugin) => ({ candidate: consumePluginDefinitionCandidate(plugin) })),
		)
		const declared = new Map(
			application.config.records.map((record) => [pluginNodeIndexKey(record.owner), record]),
		)
		const nodes: NodeValidation[] = []
		const owners = new Map(
			[
				...fileOwners,
				...application.declaredNodes,
				...[...plugins].map((plugin) => plugin.nodeAddress()),
			].map((owner) => [pluginNodeIndexKey(owner), owner]),
		)
		const saved = new Map(
			document.records.map((record) => [pluginNodeIndexKey(record.owner), record.config]),
		)
		for (const [key, owner] of owners) {
			const config = saved.get(key)
			const node = formatPluginNodeReference(owner)
			const definition = catalog.byDefinition.get(pluginDefinitionIndexKey(owner.definition))
			if (!definition) {
				nodes.push({ node, status: 'unverified', reason: 'Plugin definition unavailable' })
				continue
			}
			const schema = definition.candidate.declaration.config?.schema
			if (!schema) {
				if (config !== undefined)
					nodes.push({
						node,
						status: 'invalid',
						issues: [
							{
								stage: 'schema',
								path: [],
								...document.locate(['pluginNodes', node, 'config']),
								message: 'Plugin declares no config schema',
							},
						],
					})
				else nodes.push({ node, status: 'unverified', reason: 'Plugin declares no config schema' })
				continue
			}
			const declaration = declared.get(pluginNodeIndexKey(owner))
			const mode = declaration?.mode ?? application.config.mode
			const effective = composeConfigInput(declaration?.config, config, mode)
			const result = await validateConfigRecord(schema, effective)
			if (result.ok === true) {
				nodes.push({ node, status: 'valid' })
			} else {
				const issues = Object.values(result.errors)
					.flatMap((fields) => Object.values(fields).flat())
					.map((issue) => {
						const at = document.locate(['pluginNodes', node, 'config', ...issue.path])
						return {
							stage: 'schema' as const,
							path: issue.path,
							message: issue.message,
							line: at?.line,
							column: at?.column,
						}
					})
				nodes.push({ node, status: 'invalid', issues })
			}
		}
		return { file, document: structure, nodes }
	} catch (error) {
		if (
			error instanceof InputBindingError &&
			(error.code === 'MISSING_INPUT' || error.code === 'FILE_READ_FAILED')
		)
			return unverified(error.message)
		throw error
	} finally {
		loader.close()
	}
}
