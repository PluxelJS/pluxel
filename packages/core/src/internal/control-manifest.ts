import {
	formatPluginDefinitionReference,
	parsePluginDefinitionAddress,
	pluginDefinitionIndexKey,
	type PluginDefinitionAddress,
} from '../plugins/runtime/identity'

export const PLUGIN_CONTROL_MANIFEST_FORMAT = 5 as const

export type PluginControlDescriptorData = Readonly<{
	format: 3
	definition: PluginDefinitionAddress
	forkable: boolean
	contracts: Readonly<{ config: string | null; instance: string }>
}>

export type PluginControlManifest = Readonly<{
	format: typeof PLUGIN_CONTROL_MANIFEST_FORMAT
	compiler: string
	snapshot: string
	definitions: readonly Readonly<{
		definition: PluginDefinitionAddress
		module: string
		exportName: string
		forkable: boolean
		contracts: PluginControlDescriptorData['contracts']
		source: string
	}>[]
	services: readonly ServiceControlManifestEntry[]
	files: readonly Readonly<{ path: string; size: number; sha256: string }>[]
}>

/** Aggregate Plugin and nested Part requirements from the package compiler. */
export type PluginControlDependencies = Readonly<{
	requires: readonly PluginDefinitionAddress[]
	optional: readonly PluginDefinitionAddress[]
	attachments?: readonly PluginDefinitionAddress[]
	provides?: PluginDefinitionAddress
	forkable?: boolean
}>

/** Validate a single publisher's declaration using the same contract as package control material. */
export function parsePluginControlDependencyFacts(value: unknown): PluginControlDependencies {
	if (!value || typeof value !== 'object')
		throw new TypeError('Invalid Plugin dependency declaration')
	const fields = ['requires', 'optional']
	for (const field of ['provides', 'forkable', 'attachments'])
		if (Object.hasOwn(value, field)) fields.push(field)
	const row = record(value, fields, 'Plugin dependency declaration')
	const seen = new Set<string>()
	const addresses = (items: unknown, unique = seen) => {
		if (!Array.isArray(items)) throw new TypeError('Plugin dependency addresses must be an array')
		return Object.freeze(
			Array.from(items, (item) => {
				const address = parsePluginDefinitionAddress(item)
				const target = pluginDefinitionIndexKey(address)
				if (unique.has(target)) throw new TypeError('Duplicate Plugin dependency address')
				unique.add(target)
				return address
			}),
		)
	}
	if (Object.hasOwn(row, 'forkable') && typeof row.forkable !== 'boolean')
		throw new TypeError('Invalid Plugin forkability')
	return Object.freeze({
		requires: addresses(row.requires),
		optional: addresses(row.optional),
		...(Object.hasOwn(row, 'attachments') && {
			attachments: addresses(row.attachments, new Set<string>()),
		}),
		...(Object.hasOwn(row, 'provides') && { provides: parsePluginDefinitionAddress(row.provides) }),
		...(typeof row.forkable === 'boolean' && { forkable: row.forkable }),
	})
}

/** Read only explicitly reported definitions. A missing row means the compiler could not prove the whole Part tree. */
export function parsePluginControlDependencies(
	text: string,
	manifest: Pick<PluginControlManifest, 'definitions'>,
): ReadonlyMap<string, PluginControlDependencies> {
	const input = record(
		JSON.parse(text),
		['format', 'definitions'],
		'Plugin dependency declarations',
	)
	if (
		input.format !== 1 ||
		!Array.isArray(input.definitions) ||
		input.definitions.length > manifest.definitions.length
	)
		throw new TypeError('Invalid Plugin dependency declarations')
	const known = new Set(
		manifest.definitions.map((item) => pluginDefinitionIndexKey(item.definition)),
	)
	const declarations = new Map<string, PluginControlDependencies>()
	for (const raw of input.definitions) {
		if (!raw || typeof raw !== 'object')
			throw new TypeError('Invalid Plugin dependency declaration')
		const { definition, ...facts } = raw
		const key = pluginDefinitionIndexKey(parsePluginDefinitionAddress(definition))
		if (!known.delete(key)) throw new TypeError('Unknown or repeated Plugin dependency declaration')
		declarations.set(key, parsePluginControlDependencyFacts(facts))
	}
	return declarations
}

type ControlCatalogSummary = Readonly<{
	reference: string
	exportName: string
	documentation?: string
	/** Absent when the material provides no index. An empty array means no public members. */
	members?: readonly string[]
}>

export type ControlCatalogPluginEntry = ControlCatalogSummary &
	Readonly<{ kind: 'plugin'; hasConfig: boolean }>
export type ControlCatalogServiceEntry = ControlCatalogSummary &
	Readonly<{ kind: 'service'; access: ServiceControlManifestEntry['access'] }>
export type ControlCatalogEntry = ControlCatalogPluginEntry | ControlCatalogServiceEntry

/** Keep one complete Plugin or Service on each line for JSON readers and text searches. */
export function renderControlCatalog(entries: readonly ControlCatalogEntry[]): string {
	if (entries.length === 0) return '[]\n'
	const lines = entries.map((entry) => {
		const { kind, reference, exportName, documentation, members } = entry
		return JSON.stringify({
			kind,
			reference,
			exportName,
			...(entry.kind === 'plugin' ? { hasConfig: entry.hasConfig } : { access: entry.access }),
			documentation,
			members,
		})
	})
	return `[\n${lines.join(',\n')}\n]\n`
}

/** An explicit catalog must describe every manifest entry exactly once. */
export function parseControlCatalog(
	text: string | undefined,
	manifest: Pick<PluginControlManifest, 'definitions' | 'services'>,
): readonly ControlCatalogEntry[] {
	const plugins = manifest.definitions.map(({ definition, exportName, contracts }) =>
		Object.freeze({
			kind: 'plugin' as const,
			reference: formatPluginDefinitionReference(definition),
			exportName,
			hasConfig: contracts.config !== null,
		}),
	)
	const services = manifest.services.map(({ definition, exportName, access }) =>
		Object.freeze({
			kind: 'service' as const,
			reference: formatPluginDefinitionReference(definition),
			exportName,
			access,
		}),
	)
	const entries = [...plugins, ...services]
	if (text === undefined) return Object.freeze(entries)
	const rows: unknown = JSON.parse(text)
	if (!Array.isArray(rows)) throw new TypeError('Invalid control catalog')
	if (rows.length !== entries.length)
		throw new TypeError('Control catalog does not cover the manifest definitions')
	const expected = new Map(entries.map((entry) => [`${entry.kind}:${entry.reference}`, entry]))
	const result = rows.map((value: unknown) => {
		if (!value || typeof value !== 'object') throw new TypeError('Invalid control catalog entry')
		const kind = 'kind' in value ? value.kind : undefined
		if (kind !== 'plugin' && kind !== 'service') throw new TypeError('Invalid control catalog kind')
		const keys = ['kind', 'reference', 'exportName', kind === 'plugin' ? 'hasConfig' : 'access']
		for (const key of ['documentation', 'members']) if (Object.hasOwn(value, key)) keys.push(key)
		const row = record(value, keys, 'Control catalog entry')
		const { reference, documentation, members } = row
		if (typeof reference !== 'string') throw new TypeError('Invalid control catalog reference')
		const key = `${kind}:${reference}`
		const entry = expected.get(key)
		if (
			!entry ||
			entry.exportName !== row.exportName ||
			(entry.kind === 'plugin' ? entry.hasConfig !== row.hasConfig : entry.access !== row.access)
		)
			throw new TypeError(`Control catalog does not match manifest definition: ${key}`)
		expected.delete(key)
		if (documentation !== undefined && typeof documentation !== 'string')
			throw new TypeError('Invalid control catalog documentation')
		if (
			members !== undefined &&
			(!Array.isArray(members) ||
				!members.every((name: unknown) => typeof name === 'string') ||
				new Set(members).size !== members.length)
		)
			throw new TypeError('Invalid control catalog member names')
		return Object.freeze({
			...entry,
			...(typeof documentation === 'string' && { documentation }),
			...(Array.isArray(members) && { members: Object.freeze(members as string[]) }),
		})
	})
	return Object.freeze(result)
}

export type ServiceControlDescriptorData = Readonly<{
	format: 1
	definition: PluginDefinitionAddress
	contract: string
	access: 'all' | 'root' | 'owner'
}>
export type ServiceControlManifestEntry = Readonly<{
	definition: PluginDefinitionAddress
	module: string
	exportName: string
	contract: string
	access: 'all' | 'root' | 'owner'
	source: string
}>

/** SHA-256 for UTF-8 control materials without a Node dependency. */
export async function controlSha256(content: string | Uint8Array): Promise<string> {
	const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
	const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))
	return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('')
}

/** Stable JSON encoding. Array order is meaningful; object property order is not. */
export function encodeControlData(value: unknown): string {
	if (value === null || typeof value !== 'object') return JSON.stringify(value)
	if (Array.isArray(value)) return `[${value.map(encodeControlData).join(',')}]`
	return `{${Object.keys(value)
		.sort()
		.map(
			(key) =>
				`${JSON.stringify(key)}:${encodeControlData((value as Record<string, unknown>)[key])}`,
		)
		.join(',')}}`
}

/** Deterministic provider template; its sole import is bound by the receiving framework. */
export function renderPluginDescriptors(
	descriptors: readonly Readonly<{ exportName: string; descriptor: PluginControlDescriptorData }>[],
	services: readonly Readonly<{
		exportName: string
		descriptor: ServiceControlDescriptorData
	}>[] = [],
): string {
	let factory = '__pluxel_control_reference'
	const names = new Set([...descriptors, ...services].map(({ exportName }) => exportName))
	while (names.has(factory)) factory += '$'
	let serviceFactory = '__pluxel_service_reference'
	while (names.has(serviceFactory) || serviceFactory === factory) serviceFactory += '$'
	return (
		`import { ${[descriptors.length > 0 ? `createPluginControlReference as ${factory}` : undefined, services.length > 0 ? `createServiceControlReference as ${serviceFactory}` : undefined].filter(Boolean).join(', ')} } from '@pluxel/core/internal/control-reference';\n` +
		descriptors
			.map(({ exportName, descriptor }) => {
				if (!isControlExportName(exportName)) throw new TypeError('Invalid control export name')
				const parsed = parsePluginControlDescriptor(descriptor)
				return `export const ${exportName} = ${factory}(${encodeControlData(parsed)});\n`
			})
			.join('') +
		services
			.map(({ exportName, descriptor }) => {
				if (!isControlExportName(exportName))
					throw new TypeError('Invalid service control export name')
				return `export const ${exportName} = ${serviceFactory}(${encodeControlData(parseServiceControlDescriptor(descriptor))});\n`
			})
			.join('')
	)
}

function record(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
	if (
		!value ||
		typeof value !== 'object' ||
		Array.isArray(value) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(value))
	)
		throw new TypeError(`${label} must be a plain object`)
	const own = Reflect.ownKeys(value)
	if (
		own.length !== keys.length ||
		own.some((key) => typeof key !== 'string' || !keys.includes(key))
	)
		throw new TypeError(`${label} contains unexpected or missing fields`)
	for (const key of keys)
		if (!Object.hasOwn(value, key) || !('value' in Object.getOwnPropertyDescriptor(value, key)!))
			throw new TypeError(`${label}.${key} must be a data property`)
	return value as Record<string, unknown>
}

export function parsePluginControlDescriptor(value: unknown): PluginControlDescriptorData {
	const item = record(
		value,
		['format', 'definition', 'forkable', 'contracts'],
		'Control descriptor',
	)
	if (item.format !== 3) throw new TypeError('Unsupported control descriptor format')
	if (typeof item.forkable !== 'boolean')
		throw new TypeError('Control descriptor forkable must be a boolean')
	const contracts = record(item.contracts, ['config', 'instance'], 'Control contracts')
	if (
		(contracts.config !== null && !isContract(contracts.config)) ||
		!isContract(contracts.instance)
	)
		throw new TypeError('Invalid control contract digest')
	return Object.freeze({
		format: 3,
		definition: parsePluginDefinitionAddress(item.definition),
		forkable: item.forkable,
		contracts: Object.freeze({
			config: contracts.config as string | null,
			instance: contracts.instance as string,
		}),
	})
}

export function parseServiceControlDescriptor(value: unknown): ServiceControlDescriptorData {
	const item = record(
		value,
		['format', 'definition', 'contract', 'access'],
		'Service control descriptor',
	)
	if (
		item.format !== 1 ||
		!isContract(item.contract) ||
		!['all', 'root', 'owner'].includes(String(item.access))
	)
		throw new TypeError('Invalid service control descriptor')
	return Object.freeze({
		format: 1,
		definition: parsePluginDefinitionAddress(item.definition),
		contract: item.contract as string,
		access: item.access as ServiceControlDescriptorData['access'],
	})
}

const isContract = (value: unknown): value is string =>
	typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
const reservedControlNames = new Set(
	'arguments await break case catch class const continue debugger default delete do else enum eval export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield'.split(
		' ',
	),
)
export const isControlExportName = (value: unknown): value is string =>
	typeof value === 'string' &&
	value.length <= 256 &&
	/^[A-Za-z_$][\w$]*$/.test(value) &&
	!reservedControlNames.has(value)
export const isControlFilePath = (value: unknown): value is string =>
	typeof value === 'string' &&
	value.length <= 512 &&
	!value.includes('\\') &&
	!value.includes('\0') &&
	!value.startsWith('/') &&
	value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')

/** Parse untrusted material metadata before any path is opened or JavaScript is admitted. */
export function parsePluginControlManifest(value: unknown, source?: string): PluginControlManifest {
	const item = record(
		value,
		['format', 'compiler', 'snapshot', 'definitions', 'services', 'files'],
		'Control manifest',
	)
	if (item.format !== PLUGIN_CONTROL_MANIFEST_FORMAT)
		throw new TypeError(
			`Unsupported control manifest format ${String(item.format)}${source ? ` in ${source}` : ''}. Expected ${PLUGIN_CONTROL_MANIFEST_FORMAT}. Please rebuild the control material with the current toolchain.`,
		)
	if (
		typeof item.compiler !== 'string' ||
		item.compiler.length > 256 ||
		!isContract(item.snapshot) ||
		!Array.isArray(item.definitions) ||
		item.definitions.length > 4096 ||
		!Array.isArray(item.services) ||
		item.services.length > 4096 ||
		!Array.isArray(item.files) ||
		item.files.length > 16384
	)
		throw new TypeError('Invalid control manifest')
	const names = new Set<string>(),
		identities = new Set<string>(),
		paths = new Set<string>()
	const definitions = item.definitions.map((raw) => {
		const entry = record(
			raw,
			['definition', 'module', 'exportName', 'forkable', 'contracts', 'source'],
			'Control definition',
		)
		const descriptor = parsePluginControlDescriptor({
			format: 3,
			definition: entry.definition,
			forkable: entry.forkable,
			contracts: entry.contracts,
		})
		const module = entry.module
		if (
			!isControlFilePath(module) ||
			!module.endsWith('.mjs') ||
			!isControlExportName(entry.exportName) ||
			names.has(`${module}\0${entry.exportName}`) ||
			typeof entry.source !== 'string' ||
			entry.source.length > 1024
		)
			throw new TypeError('Invalid control definition export/source')
		const key = pluginDefinitionIndexKey(descriptor.definition)
		if (identities.has(key)) throw new TypeError('Duplicate control definition identity')
		names.add(`${module}\0${entry.exportName}`)
		identities.add(key)
		return Object.freeze({
			definition: descriptor.definition,
			module,
			exportName: entry.exportName,
			forkable: descriptor.forkable,
			contracts: descriptor.contracts,
			source: entry.source,
		})
	})
	const services = item.services.map((raw) => {
		const entry = record(
			raw,
			['definition', 'module', 'exportName', 'contract', 'access', 'source'],
			'Service control definition',
		)
		const descriptor = parseServiceControlDescriptor({
			format: 1,
			definition: entry.definition,
			contract: entry.contract,
			access: entry.access,
		})
		const module = entry.module
		if (
			!isControlFilePath(module) ||
			!module.endsWith('.mjs') ||
			!isControlExportName(entry.exportName) ||
			names.has(`${module}\0${entry.exportName}`) ||
			typeof entry.source !== 'string' ||
			entry.source.length > 1024
		)
			throw new TypeError('Invalid service control definition export/source')
		const key = `service:${pluginDefinitionIndexKey(descriptor.definition)}`
		if (identities.has(key)) throw new TypeError('Duplicate service control definition identity')
		names.add(`${module}\0${entry.exportName}`)
		identities.add(key)
		return Object.freeze({
			definition: descriptor.definition,
			module,
			exportName: entry.exportName,
			contract: descriptor.contract,
			access: descriptor.access,
			source: entry.source,
		})
	})
	let total = 0
	const files = item.files.map((raw) => {
		const file = record(raw, ['path', 'size', 'sha256'], 'Control file')
		if (
			!isControlFilePath(file.path) ||
			file.path === 'manifest.json' ||
			paths.has(file.path) ||
			!Number.isSafeInteger(file.size) ||
			(file.size as number) < 0 ||
			(file.size as number) > 16 * 1024 * 1024 ||
			typeof file.sha256 !== 'string' ||
			!/^[a-f0-9]{64}$/.test(file.sha256)
		)
			throw new TypeError('Invalid control file entry')
		total += file.size as number
		paths.add(file.path)
		return Object.freeze({ path: file.path, size: file.size as number, sha256: file.sha256 })
	})
	if (
		total > 64 * 1024 * 1024 ||
		[...definitions, ...services].some(
			({ module }) => !paths.has(module) || !paths.has(module.slice(0, -4) + '.d.mts'),
		)
	)
		throw new TypeError('Control material is incomplete or exceeds its budget')
	const unsigned = {
		format: PLUGIN_CONTROL_MANIFEST_FORMAT,
		compiler: item.compiler,
		definitions,
		services,
		files,
	}
	return Object.freeze({ ...unsigned, snapshot: item.snapshot as string })
}

/** Verify all files and every exact framework-generated executable module. */
export function verifyPluginControlMaterialSync(
	value: unknown,
	files: Readonly<Record<string, string>>,
	sha256: (content: string | Uint8Array) => string,
): PluginControlManifest {
	const manifest = parsePluginControlManifest(value)
	const { snapshot, ...unsigned } = manifest
	if (`sha256:${sha256(encodeControlData(unsigned))}` !== snapshot)
		throw new TypeError('Control manifest snapshot mismatch')
	const expected = new Set(['manifest.json', ...manifest.files.map((file) => file.path)])
	if (
		Object.keys(files).length !== expected.size ||
		Object.keys(files).some((path) => !expected.has(path))
	)
		throw new TypeError('Control material file set mismatch')
	for (const file of manifest.files) {
		const contents = files[file.path]
		if (
			typeof contents !== 'string' ||
			new TextEncoder().encode(contents).byteLength !== file.size ||
			sha256(contents) !== file.sha256
		)
			throw new TypeError(`Control file integrity mismatch: ${file.path}`)
	}
	if (files['manifest.json'] !== `${encodeControlData(manifest)}\n`)
		throw new TypeError('Control manifest file mismatch')
	if (Object.hasOwn(files, 'catalog.json')) parseControlCatalog(files['catalog.json']!, manifest)
	if (Object.hasOwn(files, 'dependencies.json'))
		parsePluginControlDependencies(files['dependencies.json']!, manifest)
	const modules = new Map<string, PluginControlManifest['definitions'][number][]>()
	for (const entry of manifest.definitions) {
		const definitions = modules.get(entry.module) ?? []
		definitions.push(entry)
		modules.set(entry.module, definitions)
	}
	for (const file of manifest.files) {
		if (!file.path.endsWith('.mjs')) continue
		const definitions = modules.get(file.path)
		const services = manifest.services.filter((entry) => entry.module === file.path)
		if (
			(!definitions && services.length === 0) ||
			files[file.path] !==
				renderPluginDescriptors(
					(definitions ?? []).map((entry) => ({
						exportName: entry.exportName,
						descriptor: {
							format: 3,
							definition: entry.definition,
							forkable: entry.forkable,
							contracts: entry.contracts,
						},
					})),
					services.map((entry) => ({
						exportName: entry.exportName,
						descriptor: {
							format: 1,
							definition: entry.definition,
							contract: entry.contract,
							access: entry.access,
						},
					})),
				)
		)
			throw new TypeError(
				`Control entry is not the deterministic provider emitter output: ${file.path}`,
			)
	}
	return manifest
}

export async function verifyPluginControlMaterial(
	value: unknown,
	files: Readonly<Record<string, string>>,
): Promise<PluginControlManifest> {
	const { snapshot: _snapshot, ...unsigned } = parsePluginControlManifest(value)
	const contents = [encodeControlData(unsigned), ...Object.values(files)]
	const digests = new Map(
		await Promise.all(
			contents.map(async (content) => [content, await controlSha256(content)] as const),
		),
	)
	return verifyPluginControlMaterialSync(value, files, (content) => {
		if (typeof content !== 'string' || !digests.has(content))
			throw new TypeError('Unexpected control digest input')
		return digests.get(content)!
	})
}
