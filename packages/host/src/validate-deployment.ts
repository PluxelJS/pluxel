import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
	formatPluginDefinitionReference,
	formatPluginNodeReference,
	parsePluginNodeReference,
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
} from '@pluxel/core'
import {
	consumePluginDefinitionCandidate,
	configSecretKey,
	visitConfigSecrets,
} from '@pluxel/core/internal'
import { encodeConfigRecord } from '@pluxel/core/internal/config-values'
import { validateConfigRecord } from '@pluxel/core/services'
import { toJsonSchema } from '@valibot/to-json-schema'
import type { StandardJSONSchemaV1 } from '@standard-schema/spec'
import { InputBindingError } from './bindings'
import {
	createPluginCatalogSnapshot,
	pluginCatalogEntry,
	type PluginCatalogSnapshot,
} from './catalog'
import { composeConfigInput, configProvenance } from './config-records'
import { describeConfigSources, shadowedConfigPaths } from './config-store'
import {
	DeploymentDocumentError,
	parseDeploymentDocument,
	type DeploymentDocument,
} from './deployment-document'
import { readDeploymentText } from './deployment-text'
import {
	declaredNodeInputs,
	resolvedConfigOptions,
	validateInputBindingCandidates,
	type UnverifiedVaultInput,
} from './input-bindings'
import { assertNoPlaintextSecrets, composeConfigSecrets, noConfigSecrets } from './config-secrets'
import { configHasPath } from './config-paths'
import {
	validateHostPolicyChange,
	HostPolicyMutationRejectedError,
	type HostPolicyMutationRejection,
} from './mutation'
import { createNativeSourceLoader } from './native-source-loader'
import { readModuleDeployment, resolveHostApplication } from './node-application'
import { HostPolicyInputError } from './policy-input'
import type { HostGraphPolicySnapshot } from './policy'
import { discoverPluginSources } from './source-discovery'
import { assertPolicyGraphReferences, resolveHostPolicyValues } from './state-store'

type SourcePath = readonly (string | number)[]
type ValidationIssue = Readonly<{
	stage: 'schema' | 'policy'
	code?: 'secret_in_plaintext_config'
	path: SourcePath
	message: string
	line?: number
	column?: number
	locatedPath?: SourcePath
}>
type NodeValidation =
	| { node: string; status: 'valid'; effective?: EffectiveConfig }
	| { node: string; status: 'unverified'; reason: string; effective?: EffectiveConfig }
	| { node: string; status: 'invalid'; issues: ValidationIssue[]; effective?: EffectiveConfig }
type EffectiveConfig = Readonly<{
	mode: string
	input: Record<string, unknown>
	sources: ReturnType<typeof describeConfigSources>
	shadowedPaths: ReturnType<typeof shadowedConfigPaths>
}>
type VaultValidation = Omit<UnverifiedVaultInput, 'owner'> & { node: string; status: 'unverified' }
type PolicyValidation =
	| { status: 'valid' }
	| { status: 'unverified'; reason: string }
	| { status: 'invalid'; issues: ValidationIssue[] }
type ValidationOptions = Readonly<{
	root: string
	application?: string
	env?: Readonly<Record<string, string | undefined>>
}>
export type DeploymentValidationOptions = ValidationOptions &
	Readonly<{ file: string; node?: string; includeEffective?: boolean }>
export type DeploymentConfigSchemaOptions = ValidationOptions &
	Readonly<{ application: string; node: string }>
export type DeploymentValidationReport = Readonly<{
	file: string
	document:
		| { status: 'valid' }
		| {
				status: 'invalid'
				issue: {
					stage: 'yaml' | 'deployment'
					path: SourcePath
					node?: string
					message: string
					line?: number
					column?: number
					locatedPath?: SourcePath
				}
		  }
	policy: PolicyValidation
	nodes: readonly NodeValidation[]
	unverifiedVault: readonly VaultValidation[]
	unverifiedSecrets: readonly { node: string; path: readonly string[] }[]
}>

const noPolicy: HostGraphPolicySnapshot = {
	forks: [],
	autoStart: [],
	providerDefaults: [],
	dependencyOverrides: [],
}

async function withApplication<T>(
	options: ValidationOptions & { application: string },
	fn: (input: {
		application: Awaited<ReturnType<typeof resolveHostApplication>>
		catalog: PluginCatalogSnapshot
	}) => T | Promise<T>,
): Promise<T> {
	const entry = await realpath(resolve(options.root, options.application))
	const loader = await createNativeSourceLoader({ root: options.root })
	try {
		const factory = await loader.loadApplication(entry)
		const application = await resolveHostApplication(factory, {
			root: options.root,
			mode: 'production',
			env: options.env ?? {},
			bindings: {},
			validateOnly: true,
			deployment: await readModuleDeployment(entry),
		})
		const plugins = new Set(application.plugins)
		for (const path of await discoverPluginSources({
			root: options.root,
			sources: application.sources,
		})) {
			for (const plugin of await loader.load(path)) plugins.add(plugin)
		}
		await validateInputBindingCandidates([...plugins], application)
		const catalog = createPluginCatalogSnapshot(
			0,
			[...plugins].map((plugin) => ({ candidate: consumePluginDefinitionCandidate(plugin) })),
		)
		return await fn({
			application: { ...application, config: resolvedConfigOptions(application.config) },
			catalog,
		})
	} finally {
		loader.close()
	}
}

/** Validate a deployment without preparing a Host, starting plugins, or opening a Vault. */
export function validateDeploymentFile(
	options: DeploymentValidationOptions,
): Promise<DeploymentValidationReport> {
	return validateDeployment(options, readDeploymentText)
}

/** The caller supplies the candidate bytes as YAML text. The file only identifies diagnostics. */
export function validateDeploymentText(
	options: DeploymentValidationOptions & Readonly<{ text: string }>,
): Promise<DeploymentValidationReport> {
	if (typeof options.text !== 'string') throw new TypeError('Expected deployment YAML text')
	return validateDeployment(options, () => options.text)
}

async function validateDeployment(
	options: DeploymentValidationOptions,
	read: (file: string) => string | Promise<string>,
): Promise<DeploymentValidationReport> {
	const root = resolve(options.root)
	const file = resolve(root, options.file)
	let document: DeploymentDocument
	try {
		document = parseDeploymentDocument(await read(file))
	} catch (error) {
		if (!(error instanceof DeploymentDocumentError) && !(error instanceof RangeError)) throw error
		const path = error instanceof DeploymentDocumentError ? error.path : []
		const node = path[0] === 'pluginNodes' && typeof path[1] === 'string' ? path[1] : undefined
		return {
			file,
			document: {
				status: 'invalid' as const,
				issue: {
					stage: error instanceof DeploymentDocumentError ? error.stage : 'deployment',
					path,
					node,
					...(error instanceof DeploymentDocumentError ? error.location : undefined),
					message: error instanceof DeploymentDocumentError ? error.reason : error.message,
				},
			},
			policy: { status: 'unverified', reason: 'Document is invalid' } satisfies PolicyValidation,
			nodes: [] as NodeValidation[],
			unverifiedVault: [] as VaultValidation[],
			unverifiedSecrets: [] as { node: string; path: readonly string[] }[],
		}
	}
	const structure = { status: 'valid' as const }
	const fileOwners = Object.keys(document.tree.pluginNodes ?? {}).map(parsePluginNodeReference)
	const selectedOwner =
		options.node === undefined ? undefined : parsePluginNodeReference(options.node)
	const unverified = (reason: string) => ({
		file,
		document: structure,
		policy: { status: 'unverified', reason } satisfies PolicyValidation,
		nodes: (selectedOwner ? [selectedOwner] : fileOwners).map((owner): NodeValidation => ({
			node: formatPluginNodeReference(owner),
			status: 'unverified',
			reason,
		})),
		unverifiedVault: [] as VaultValidation[],
		unverifiedSecrets: [] as { node: string; path: readonly string[] }[],
	})
	if (!options.application)
		return unverified('Application schemas and deployment bindings were not supplied')
	try {
		return await withApplication(
			{ ...options, root, application: options.application },
			async ({ application, catalog }) => {
				const state = resolveHostPolicyValues(application.policy, document.policy)
				const policy = validatePolicy(catalog, state, document)
				const activeForks = new Set(state.forks.map(pluginNodeIndexKey))
				const declared = new Map(
					application.config.records.map((record) => [pluginNodeIndexKey(record.owner), record]),
				)
				const nodes: NodeValidation[] = []
				const unverifiedSecrets: { node: string; path: readonly string[] }[] = []
				const owners = selectedOwner
					? [selectedOwner]
					: [
							...new Map(
								[
									...fileOwners,
									...application.declaredNodes,
									...state.forks,
									...[...catalog.byDefinition.values()].map((entry) =>
										entry.candidate.implementation.nodeAddress(),
									),
								].map((owner) => [pluginNodeIndexKey(owner), owner]),
							).values(),
						]
				const saved = new Map(
					document.records.map((record) => [pluginNodeIndexKey(record.owner), record.config]),
				)
				for (const owner of owners) {
					const key = pluginNodeIndexKey(owner)
					const node = formatPluginNodeReference(owner)
					const inactive = owner.variant === 'fork' && !activeForks.has(key)
					if (inactive && !selectedOwner && !saved.has(key)) continue
					const definition = catalog.byDefinition.get(pluginDefinitionIndexKey(owner.definition))
					if (!definition) {
						nodes.push({
							node,
							status: 'unverified',
							reason: inactive ? 'Fork is not deployed' : 'Plugin definition unavailable',
						})
						continue
					}
					const config = saved.get(key)
					const schema = definition.candidate.declaration.config?.schema
					if (!schema) {
						if (inactive) nodes.push({ node, status: 'unverified', reason: 'Fork is not deployed' })
						else if (config !== undefined)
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
						else if (selectedOwner)
							nodes.push({ node, status: 'unverified', reason: 'Plugin declares no config schema' })
						continue
					}
					const declaration = declared.get(key)
					const mode = declaration?.mode ?? application.config.mode
					const input = composeConfigInput(declaration?.config, config, mode)
					let effective: EffectiveConfig | undefined
					try {
						if (config) {
							assertNoPlaintextSecrets(schema, config, config)
							assertNoPlaintextSecrets(schema, config, input)
						}
					} catch (error) {
						if (
							!(error instanceof InputBindingError) ||
							error.code !== 'secret_in_plaintext_config'
						)
							throw error
						const path = error.path ?? []
						nodes.push({
							node,
							status: 'invalid',
							issues: [
								{
									stage: 'schema',
									code: error.code,
									path,
									message: error.message,
									...document.locate(['pluginNodes', node, 'config', ...path]),
								},
							],
						})
						continue
					}
					if (inactive) {
						nodes.push({ node, status: 'unverified', reason: 'Fork is not deployed' })
						continue
					}
					if (options.includeEffective) {
						const sources = describeConfigSources({
							owner,
							declared: declaration?.config,
							managed: config ?? null,
							mode,
							readonly: application.document !== false && !!application.document?.readOnly,
							savedKind: 'saved',
							bindings: configProvenance(application.config).sources,
							effective: input,
						})
						effective = {
							mode,
							input: await encodeConfigRecord(input),
							sources,
							shadowedPaths: shadowedConfigPaths(config ?? null, declaration?.config, mode),
						}
					}
					const { effective: full } = composeConfigSecrets(schema, input, mode, {
						...noConfigSecrets,
						declared: declaredNodeInputs(application.config, owner)?.secrets ?? [],
					})
					const result = await validateConfigRecord(schema, full)
					const details = effective ? { effective } : {}
					const missing = new Map<string, readonly string[]>()
					let hasSecrets = false
					visitConfigSecrets(schema, full, ({ path, present }) => {
						hasSecrets = true
						if (!present && (path.length === 1 || configHasPath(full, path.slice(0, -1))))
							missing.set(configSecretKey(path), path)
					})
					const issues: ValidationIssue[] = []
					if (result.ok === false) {
						for (const issue of Object.values(result.errors).flatMap((fields) =>
							Object.values(fields).flat(),
						)) {
							const secretKey = configSecretKey(issue.path.map(String))
							const path = missing.get(secretKey)
							if (path) {
								unverifiedSecrets.push({ node, path })
								missing.delete(secretKey)
								continue
							}
							issues.push({
								stage: 'schema',
								path: issue.path,
								message: hasSecrets
									? 'Value does not satisfy the configuration schema.'
									: issue.message,
								...document.locate(['pluginNodes', node, 'config', ...issue.path]),
							})
						}
					}
					if (issues.length > 0) nodes.push({ node, status: 'invalid', issues, ...details })
					else nodes.push({ node, status: 'valid', ...details })
				}
				return {
					file,
					document: structure,
					policy,
					nodes,
					unverifiedSecrets,
					unverifiedVault: (application.unverifiedVault ?? []).map(
						({ owner, key, source, reason }) => ({
							node: formatPluginNodeReference(owner),
							status: 'unverified' as const,
							key,
							source,
							reason,
						}),
					),
				}
			},
		)
	} catch (error) {
		if (
			error instanceof InputBindingError &&
			(error.code === 'missing_input' || error.code === 'file_read_failed')
		)
			return unverified(error.message)
		throw error
	}
}

function validatePolicy(
	catalog: PluginCatalogSnapshot,
	state: HostGraphPolicySnapshot,
	document: DeploymentDocument,
): PolicyValidation {
	try {
		assertPolicyGraphReferences(state)
		validateHostPolicyChange(catalog, noPolicy, state)
		return { status: 'valid' }
	} catch (error) {
		if (
			!(error instanceof HostPolicyMutationRejectedError) &&
			!(error instanceof HostPolicyInputError)
		)
			throw error
		const issue = error instanceof HostPolicyMutationRejectedError ? error.issue : undefined
		if (
			issue?.code === 'definition_unavailable' ||
			(issue && 'node' in issue && !pluginCatalogEntry(catalog, issue.node.definition))
		)
			return { status: 'unverified', reason: issue.message }
		const path = issue ? policyIssuePath(issue, document) : ['policy']
		return {
			status: 'invalid',
			issues: [
				{
					stage: 'policy',
					path,
					message: issue?.message ?? error.message,
					...document.locate(path),
				},
			],
		}
	}
}

function policyIssuePath(
	issue: HostPolicyMutationRejection,
	document: DeploymentDocument,
): SourcePath {
	if (issue.code === 'not_forkable')
		return ['pluginNodes', formatPluginNodeReference(issue.node), 'deploy']
	if (issue.code === 'requirement_not_found')
		return [
			'pluginNodes',
			formatPluginNodeReference(issue.consumer),
			'dependencyOverrides',
			formatPluginDefinitionReference(issue.requirement),
		]
	if (issue.code === 'provider_incompatible') {
		const override = document.policy.dependencyOverrides?.find(
			(choice) =>
				choice.provider &&
				pluginNodeIndexKey(choice.provider) === pluginNodeIndexKey(issue.provider) &&
				pluginDefinitionIndexKey(choice.requirement) ===
					pluginDefinitionIndexKey(issue.requirement),
		)
		if (override)
			return [
				'pluginNodes',
				formatPluginNodeReference(override.consumer),
				'dependencyOverrides',
				formatPluginDefinitionReference(issue.requirement),
			]
	}
	if ('provider' in issue) return ['policy', 'providerDefaults']
	if ('node' in issue) return ['pluginNodes', formatPluginNodeReference(issue.node)]
	return ['policy']
}

/** Emit the declaration's supported JSON input schema for IDE tooling. */
export async function readDeploymentConfigSchema(
	options: DeploymentConfigSchemaOptions,
): Promise<Readonly<Record<string, unknown>>> {
	const owner = parsePluginNodeReference(options.node)
	const root = resolve(options.root)
	return withApplication({ ...options, root }, ({ catalog }) => {
		const declaration = pluginCatalogEntry(catalog, owner.definition)?.candidate.declaration.config
		if (!declaration)
			throw new Error(`No config declaration for ${formatPluginNodeReference(owner)}`)
		const schema = declaration.schema as typeof declaration.schema & Partial<StandardJSONSchemaV1>
		const standard = (schema['~standard'] as Partial<StandardJSONSchemaV1.Props>)?.jsonSchema
		if (standard) return standard.input({ target: 'draft-2020-12' })
		if (schema['~standard'].vendor !== 'valibot')
			throw new Error('This configuration does not publish a JSON Schema')
		return {
			...toJsonSchema(schema as unknown as Parameters<typeof toJsonSchema>[0], {
				target: 'draft-2020-12',
				typeMode: 'input',
				errorMode: 'throw',
			}),
		}
	})
}
