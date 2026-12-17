import {
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
	type PluginConstructor,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	cloneConfigValue,
	configSecretKey,
	consumePluginDefinitionCandidate,
	isConfigKey,
	MAX_CONFIG_DEPTH,
	snapshotVaultBindings,
	validateVaultKey,
	visitConfigSecrets,
	type PluginConfigDefinition,
	type VaultBindingRecord,
} from '@pluxel/core/internal'
import { projectRawInput, type FormSchema } from 'valibot-form'
import { InputBindingError, inputRef, inputRefKind, type InputValueRef } from './input-refs'
import { rawInputTarget } from './input-binding-contract'
import {
	assertDataObject,
	attachConfigProvenance,
	configProvenance,
	snapshotConfigInput,
	snapshotHostConfigRecords,
	type ConfigDeclarationSource,
	type ResolvedHostConfigOptions,
} from './config-records'
import {
	configHasPath,
	configLeafPaths,
	configPathsOverlap,
	configValueAt,
	isConfigObject,
	omitConfigPath,
} from './config-paths'
import type { ResolvedHostOptions } from './node-declarations'

export type InputEnvironment = Readonly<Record<string, string | undefined>>
export type ReadInputFile = (path: string) => Promise<Uint8Array>
export type NodeInputs = Readonly<{
	owner: PluginNodeAddress
	config?: unknown
	vault?: Readonly<Record<string, InputValueRef>>
}>
export type DeclaredConfigSecret = Readonly<{
	path: readonly string[]
	source: 'env' | 'file' | 'code'
	name?: string
	value: unknown
}>
export type UnverifiedVaultInput = Readonly<{
	owner: PluginNodeAddress
	key: string
	source: 'file' | 'env'
	reason: string
}>

function fail(message: string, path?: readonly string[]): never {
	throw new InputBindingError('invalid_binding', message, path)
}

function capture(value: unknown, depth = 0): unknown {
	if (inputRef(value)) return value
	if (depth > MAX_CONFIG_DEPTH) fail('Declared config exceeds maximum nesting.')
	if (!isConfigObject(value)) return cloneConfigValue(value)
	assertDataObject(value, 'config declaration')
	return Object.freeze(
		Object.fromEntries(
			Object.entries(value).map(([key, child]) => {
				if (!isConfigKey(key)) fail('Invalid declared config key.')
				return [key, capture(child, depth + 1)]
			}),
		),
	)
}

export function snapshotNodeInputs(
	owner: PluginNodeAddress,
	config: unknown,
	vault: NodeInputs['vault'],
): NodeInputs {
	if (vault !== undefined) {
		assertDataObject(vault, 'node vault')
		for (const [key, ref] of Object.entries(vault)) {
			validateVaultKey(key)
			if (!inputRef(ref)) fail('Node vault values require an explicit input source.', [key])
		}
	}
	const layers = Array.isArray(config)
		? Object.freeze(config.map((layer) => capture(layer)))
		: capture(config)
	return { owner, config: layers, vault: vault && Object.freeze({ ...vault }) }
}

type Layer = { input: Readonly<Record<string, unknown>>; file?: string }
type Source = Pick<DeclaredConfigSecret, 'path' | 'source' | 'name'>
type Environment = {
	env: InputEnvironment
	readFile?: ReadInputFile
	unverifiedVault?: UnverifiedVaultInput[]
}
const missing = Symbol('optional input absent')

async function readRef(
	ref: InputValueRef,
	environment: Environment,
	inferred: 'text' | 'json' | 'binary',
	path: readonly string[],
): Promise<unknown> {
	const kind = inputRefKind(ref)
	if ('value' in ref) return ref.value
	const name = 'path' in ref ? ref.path : ref.name
	const format = ref.options.format ?? inferred
	let raw: string
	if ('path' in ref) {
		if (format === 'json' && ref.options.trimTrailingNewline !== undefined)
			fail('trimTrailingNewline cannot be used with JSON format.', path)
		if (!environment.readFile) fail('fromFile() requires a Node Host.', path)
		let bytes: Uint8Array
		try {
			bytes = await environment.readFile(name)
		} catch (error) {
			if (ref.options.optional && (error as { code?: unknown })?.code === 'ENOENT') return missing
			throw new InputBindingError(
				'file_read_failed',
				`Cannot read deployment input file ${name}.`,
				path,
			)
		}
		if (format === 'binary') return bytes
		try {
			raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
		} catch {
			throw new InputBindingError(
				'invalid_input',
				`Invalid UTF-8 in deployment input file ${name}.`,
				path,
			)
		}
		if (format === 'text' && ref.options.trimTrailingNewline !== false)
			raw = raw.replace(/\r?\n$/u, '')
	} else {
		const value = Object.hasOwn(environment.env, name) ? environment.env[name] : undefined
		if (value === undefined) {
			if (ref.options.optional) return missing
			throw new InputBindingError(
				'missing_input',
				`Required environment input ${name} is missing.`,
				path,
			)
		}
		raw = value
	}
	if (format === 'text') return raw
	try {
		return JSON.parse(raw) as unknown
	} catch {
		throw new InputBindingError(
			'invalid_input',
			`Invalid JSON in deployment ${kind} input ${name}.`,
			path,
		)
	}
}

function mergeLayers(
	base: Readonly<Record<string, unknown>>,
	next: Readonly<Record<string, unknown>>,
	atomic: ReadonlySet<string>,
	parent: readonly string[] = [],
): Record<string, unknown> {
	const merged = Object.assign(Object.create(null), base) as Record<string, unknown>
	for (const [name, value] of Object.entries(next)) {
		const path = [...parent, name]
		const previous = merged[name]
		merged[name] =
			isConfigObject(value) &&
			isConfigObject(previous) &&
			!inputRef(value) &&
			!inputRef(previous) &&
			!atomic.has(configSecretKey(path))
				? mergeLayers(previous, value, atomic, path)
				: value
	}
	return merged
}

async function readLayers(config: unknown, environment: Environment): Promise<Layer[]> {
	const layers: Layer[] = []
	for (const layer of Array.isArray(config) ? config : [config]) {
		const valueRef = inputRef(layer)
		if (valueRef && !('path' in valueRef)) fail('A config layer must be an object or fromFile().')
		const ref = valueRef && 'path' in valueRef ? valueRef : undefined
		if (ref && ref.options.format !== undefined && ref.options.format !== 'json')
			fail('A config file layer uses JSON format.')
		if (ref && ref.options.trimTrailingNewline !== undefined)
			fail('A config file layer cannot use trimTrailingNewline.')
		const input = ref ? await readRef(ref, environment, 'json', []) : layer
		if (input === missing) continue
		if (!isConfigObject(input)) fail('A config layer must contain an object.')
		layers.push(ref ? { input: snapshotConfigInput(input), file: ref.path } : { input })
	}
	return layers
}

function sourceName(ref: InputValueRef): string | undefined {
	return 'name' in ref ? ref.name : 'path' in ref ? ref.path : undefined
}

async function resolveConfig(
	node: NodeInputs,
	definition: PluginConfigDefinition | undefined,
	environment: Environment,
): Promise<{
	config: Readonly<Record<string, unknown>>
	sources: ConfigDeclarationSource[]
	secrets: readonly DeclaredConfigSecret[]
}> {
	const layers = await readLayers(node.config, environment)
	const atomic = new Map<
		string,
		{ path: readonly string[]; schema: NonNullable<PluginConfigDefinition>['schema'] }
	>()
	if (definition) {
		const shape = layers.reduce((result, { input }) => mergeLayers(result, input, new Set()), {})
		function structural(input: unknown): unknown {
			if (inputRef(input)) return undefined
			if (!isConfigObject(input)) return input
			return Object.fromEntries(
				Object.entries(input).map(([key, value]) => [key, structural(value)]),
			)
		}
		for (const layerInput of [...layers.map(({ input }) => input), shape]) {
			visitConfigSecrets(
				definition.schema,
				structural(layerInput),
				({ path, schema }) => atomic.set(configSecretKey(path), { path, schema }),
				[],
				true,
			)
		}
	}
	const atomicKeys = new Set(atomic.keys())
	const bindings: DeclaredConfigSecret[] = []
	const sources: ConfigDeclarationSource[] = []
	let merged: Record<string, unknown> = Object.create(null)
	for (const layer of layers) {
		const facts: Source[] = []
		async function decode(input: unknown, path: readonly string[]): Promise<unknown> {
			const credential = atomic.get(configSecretKey(path))
			const ref = inputRef(input)
			if (credential) {
				if (!ref && !layer.file)
					throw new InputBindingError(
						'literal_secret_in_config',
						`Literal secret at ${configSecretKey(path)} is not allowed in code configuration; provide it via fromEnv(), fromFile(), or inlineSecret().`,
						path,
					)
			} else if (ref && inputRefKind(ref) === 'code') {
				fail('inlineSecret() requires a secret() config path or a node vault key.', path)
			}
			if (ref) {
				const target = credential
					? { schema: credential.schema as FormSchema, path: [] }
					: rawInputTarget(definition, path)
				const projected = target && projectRawInput(target.schema, target.path)
				if (
					!target ||
					(!projected?.ok &&
						!('value' in ref || ('path' in ref && ref.options.format === 'binary')))
				)
					fail(`Unsupported external config input at ${configSecretKey(path)}.`, path)
				const transport = projected?.ok && projected.transport === 'string' ? 'text' : 'json'
				try {
					const decoded = await readRef(ref, environment, transport, path)
					if (decoded !== missing) {
						if (
							projected?.ok &&
							((projected.inputKind === 'number' &&
								(typeof decoded !== 'number' || !Number.isFinite(decoded))) ||
								(projected.inputKind === 'boolean' && typeof decoded !== 'boolean') ||
								(projected.expectsPlainObject && !isConfigObject(decoded)))
						)
							throw new InputBindingError(
								'invalid_input',
								`Invalid input at ${configSecretKey(path)}.`,
								path,
							)
						facts.push({ path, source: inputRefKind(ref), name: sourceName(ref) })
					}
					return decoded
				} catch (error) {
					if (
						environment.unverifiedVault &&
						error instanceof InputBindingError &&
						(error.code === 'missing_input' || error.code === 'file_read_failed')
					) {
						if (credential)
							environment.unverifiedVault.push({
								owner: node.owner,
								key: configSecretKey(path),
								source: inputRefKind(ref) === 'file' ? 'file' : 'env',
								reason: error.message,
							})
						return missing
					}
					throw error
				}
			}
			if (isConfigObject(input) && !credential) {
				const entries: [string, unknown][] = []
				for (const [key, child] of Object.entries(input)) {
					const value = await decode(child, [...path, key])
					if (value !== missing) entries.push([key, value])
				}
				return Object.fromEntries(entries)
			}
			if (layer.file) facts.push({ path, source: 'file', name: layer.file })
			return input
		}
		const decoded = (await decode(layer.input, [])) as Record<string, unknown>
		merged = mergeLayers(merged, decoded, atomicKeys)
		for (const path of configLeafPaths(decoded)) {
			for (let i = sources.length - 1; i >= 0; --i) {
				if (configPathsOverlap(sources[i]!.path, path)) sources.splice(i, 1)
			}
		}
		for (const fact of facts) {
			if (fact.name !== undefined && fact.source !== 'code')
				sources.push({
					owner: node.owner,
					path: fact.path,
					kind: fact.source,
					name: fact.name,
				})
			if (!atomic.has(configSecretKey(fact.path))) continue
			const value = configValueAt(decoded, fact.path)
			const previous = bindings.findIndex(
				(existing) => configSecretKey(existing.path) === configSecretKey(fact.path),
			)
			const binding = { ...fact, value }
			if (previous < 0) bindings.push(binding)
			else bindings[previous] = binding
		}
	}
	if (definition) {
		visitConfigSecrets(
			definition.schema,
			merged,
			({ path, present, schema }) => {
				if (!present || !configHasPath(merged, path)) return
				const key = configSecretKey(path)
				const binding = bindings.find((entry) => configSecretKey(entry.path) === key)
				if (!binding)
					throw new InputBindingError(
						'literal_secret_in_config',
						`Literal secret at ${key} is not allowed in code configuration; provide it via fromEnv(), fromFile(), or inlineSecret().`,
						path,
					)
				atomic.set(key, { path, schema })
			},
			[],
			true,
		)
	}

	for (const binding of bindings) {
		const schema = atomic.get(configSecretKey(binding.path))!.schema
		try {
			const result = await schema['~standard'].validate(binding.value)
			if (result.issues) throw new Error('Invalid credential')
		} catch {
			throw new InputBindingError(
				'invalid_input',
				`Invalid credential at ${configSecretKey(binding.path)}.`,
				binding.path,
			)
		}
		omitConfigPath(merged, binding.path)
	}
	return {
		config: snapshotConfigInput(merged),
		sources: sources.filter(({ path }) => !atomic.has(configSecretKey(path))),
		secrets: Object.freeze(bindings),
	}
}

type BoundNode = Awaited<ReturnType<typeof resolveConfig>>
type BindingState = {
	nodes: readonly NodeInputs[]
	environment: Environment
	bound: Map<string, BoundNode>
	checked: Map<string, WeakRef<PluginConfigDefinition> | null>
	privateRecords?: readonly VaultBindingRecord[]
}
const bindingStates = new WeakMap<ResolvedHostConfigOptions, BindingState>()

export function declaredNodeInputs(
	options: ResolvedHostConfigOptions,
	owner: PluginNodeAddress,
): BoundNode | undefined {
	return bindingStates.get(options)?.bound.get(pluginNodeIndexKey(owner))
}

/** External values are decoded against the schema at startup, including on forks. */
export function hasBoundConfig(
	options: ResolvedHostConfigOptions,
	plugin: PluginConstructor,
): boolean {
	const state = bindingStates.get(options)
	if (!state) return false
	const key = pluginDefinitionIndexKey(plugin.definitionAddress())
	return state.nodes.some(({ owner }) => {
		if (pluginDefinitionIndexKey(owner.definition) !== key) return false
		const input = state.bound.get(pluginNodeIndexKey(owner))
		return !!input && (input.sources.length > 0 || input.secrets.length > 0)
	})
}

export function privateVaultInputs(
	options: ResolvedHostConfigOptions,
): readonly VaultBindingRecord[] {
	return bindingStates.get(options)?.privateRecords ?? []
}

/** Bind definitions that become available through sources, and recheck retained paths on HMR. */
export async function validateInputBindingCandidates(
	plugins: readonly PluginConstructor[],
	options: Pick<ResolvedHostOptions, 'config'>,
): Promise<void> {
	const state = bindingStates.get(options.config)
	if (!state) return
	const definitions = new Map(
		plugins.map((target) => {
			const { declaration } = consumePluginDefinitionCandidate(target)
			return [pluginDefinitionIndexKey(declaration.address), declaration.config] as const
		}),
	)
	const adopted: Array<{
		key: string
		next: BoundNode
		config: PluginConfigDefinition | undefined
	}> = []
	for (const node of state.nodes) {
		if (node.config === undefined) continue
		const definitionKey = pluginDefinitionIndexKey(node.owner.definition)
		if (!definitions.has(definitionKey)) continue
		const key = pluginNodeIndexKey(node.owner)
		const config = definitions.get(definitionKey)
		// The declaration can outlive the implementation. A collected schema must
		// never compare equal to a candidate that explicitly dropped configuration.
		const priorSchema = state.checked.get(key)
		if (config ? priorSchema?.deref() === config : priorSchema === null) continue
		const next = await resolveConfig(node, config, state.environment)
		const prior = state.bound.get(key)
		if (prior) {
			const oldPaths = prior.secrets.map(({ path }) => configSecretKey(path))
			const newPaths = next.secrets.map(({ path }) => configSecretKey(path))
			if (oldPaths.length !== newPaths.length || oldPaths.some((path) => !newPaths.includes(path)))
				fail(
					'The replacement schema changes deployment credential paths. Restart the Host to adopt it.',
				)
		}
		adopted.push({ key, next: prior ?? next, config })
	}
	for (const { key, next, config } of adopted) {
		state.bound.set(key, next)
		state.checked.set(key, config ? new WeakRef(config) : null)
	}
}

export async function resolveApplicationBindings(
	options: ResolvedHostOptions,
	nodes: readonly NodeInputs[],
	env: InputEnvironment,
	readFile?: ReadInputFile,
	unverifiedVault?: UnverifiedVaultInput[],
): Promise<ResolvedHostOptions> {
	if (nodes.length === 0) return options
	const environment = { env, readFile, unverifiedVault }
	const state: BindingState = { nodes, environment, bound: new Map(), checked: new Map() }
	bindingStates.set(options.config, state)
	await validateInputBindingCandidates(options.plugins, options)
	const privateRecords: VaultBindingRecord[] = []
	for (const node of nodes) {
		for (const [key, ref] of Object.entries(node.vault ?? {})) {
			const source = inputRefKind(ref)
			try {
				const value = await readRef(ref, environment, 'text', [key])
				if (value !== missing) privateRecords.push({ owner: node.owner, key, source, value })
			} catch (error) {
				if (
					!unverifiedVault ||
					source === 'code' ||
					!(error instanceof InputBindingError) ||
					(error.code !== 'missing_input' && error.code !== 'file_read_failed')
				)
					throw error
				unverifiedVault.push({ owner: node.owner, key, source, reason: error.message })
			}
		}
	}
	const config = resolvedConfigOptions(options.config, state)
	bindingStates.set(config, state)
	state.privateRecords = snapshotVaultBindings(privateRecords)
	return Object.freeze({ ...options, config })
}

/** Materialize known inputs for offline inspection after source discovery. */
export function resolvedConfigOptions(
	options: ResolvedHostConfigOptions,
	state: BindingState | undefined = bindingStates.get(options),
): ResolvedHostConfigOptions {
	if (!state) return options
	const records = new Map(
		options.records.map((record) => [pluginNodeIndexKey(record.owner), record]),
	)
	for (const node of state.nodes) {
		const key = pluginNodeIndexKey(node.owner)
		const config = state.bound.get(key)?.config
		if (config) records.set(key, { ...records.get(key), owner: node.owner, config })
	}
	const resolved = snapshotHostConfigRecords({ ...options, records: [...records.values()] })
	attachConfigProvenance(resolved, {
		sources: Object.freeze([
			...configProvenance(options).sources,
			...[...state.bound.values()].flatMap((node) => node.sources),
		]),
	})
	bindingStates.set(resolved, state)
	return resolved
}
