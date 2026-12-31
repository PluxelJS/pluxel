import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { formatPluginDefinitionReference, pluginDefinitionIndexKey } from '@pluxel/core'
import tsrs from 'tsrs'

const version = tsrs.typescriptVersion
import {
	findServicePackage,
	readServicePackageMaterial,
	type ServicePackageOwner,
	type VerifiedServiceMaterial,
} from '../service-material'
import * as contracts from './manifest'
import type { PluginControlGeneration } from './generate'

type BundledControlMaterial = VerifiedServiceMaterial & {
	readonly plugins: ReadonlySet<string>
}

/** Verified material from the physical owners of bundled native declarations. */
export async function collectBundledControlMaterials(
	modules: Iterable<string>,
	builtPlugins?: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<readonly BundledControlMaterial[]> {
	const directories = new Map<string, ServicePackageOwner | undefined>()
	const owners = new Map<string, { owner: ServicePackageOwner; plugins: Set<string> }>()
	for (const id of modules) {
		if (id.includes('\0')) continue
		const module = id.split(/[?#]/, 1)[0]!
		if (!isAbsolute(module)) continue
		const directory = dirname(module)
		if (!directories.has(directory)) {
			directories.set(directory, await findServicePackage(module, undefined, module))
		}
		const owner = directories.get(directory)
		if (owner?.manifest.pluxel?.control === undefined) continue
		let found = owners.get(owner.root)
		if (!found) owners.set(owner.root, (found = { owner, plugins: new Set() }))
		for (const key of builtPlugins?.get(module) ?? []) found.plugins.add(key)
	}
	const materials: BundledControlMaterial[] = []
	for (const { owner, plugins } of owners.values()) {
		const material = await readServicePackageMaterial(owner, contracts)
		if (material && (material.manifest.services.length > 0 || plugins.size > 0)) {
			materials.push({ ...material, plugins })
		}
	}
	return materials.sort((a, b) => a.manifest.snapshot.localeCompare(b.manifest.snapshot))
}

const pluginTypeSuffixes = ['Instance', 'ConfigInput', 'ConfigOutput', 'ConfigDeclaration']

function claimName(names: Set<string>, requested: string, key: string, kind: 'Plugin' | 'Service') {
	const suffixes = kind === 'Plugin' ? ['', ...pluginTypeSuffixes] : ['', 'Instance']
	const used = (name: string) => suffixes.some((suffix) => names.has(name + suffix))
	let name = used(requested) ? `${kind}_${contracts.controlSha256(key).slice(0, 24)}` : requested
	while (used(name)) name += '$'
	for (const suffix of suffixes) names.add(name + suffix)
	return name
}

/** Carry native contracts through the existing application sidecar, retaining each type closure. */
export async function mergeBundledControlMaterials(
	base: PluginControlGeneration | undefined,
	dependencies: readonly BundledControlMaterial[],
): Promise<PluginControlGeneration | undefined> {
	if (dependencies.length === 0) return base
	const files: Record<string, string> = { ...base?.files }
	delete files['manifest.json']
	const catalog: contracts.ControlCatalogEntry[] = base
		? [...contracts.parseControlCatalog(files['catalog.json'], base.manifest)]
		: []
	const definitions = [...(base?.manifest.definitions ?? [])],
		services = [...(base?.manifest.services ?? [])]
	const knownServices = new Set(services.map((entry) => pluginDefinitionIndexKey(entry.definition)))
	const knownPlugins = new Set(
		definitions.map((entry) => pluginDefinitionIndexKey(entry.definition)),
	)
	const names = new Set(
		[...definitions, ...services].flatMap((entry) => [
			entry.exportName,
			`${entry.exportName}Instance`,
			`${entry.exportName}ConfigInput`,
			`${entry.exportName}ConfigOutput`,
			`${entry.exportName}ConfigDeclaration`,
		]),
	)
	const inputs: Record<string, string> = { ...base?.inputs },
		definitionInputs = { ...base?.definitionInputs }
	let declarations = files['index.d.mts'] ?? ''
	const baseServiceCount = services.length
	let added = false
	for (const dependency of dependencies) {
		const selectedServices = dependency.manifest.services.filter(
			(entry) => !knownServices.has(pluginDefinitionIndexKey(entry.definition)),
		)
		const selectedPlugins = dependency.manifest.definitions.filter((entry) => {
			const key = pluginDefinitionIndexKey(entry.definition)
			return dependency.plugins.has(key) && !knownPlugins.has(key)
		})
		if (selectedServices.length === 0 && selectedPlugins.length === 0) continue
		added = true
		const prefix = `dependencies/${dependency.manifest.snapshot.slice(7, 31)}`
		for (const [path, source] of Object.entries(dependency.files)) {
			if (path === 'manifest.json' || path === 'catalog.json' || path.endsWith('.mjs')) continue
			files[`${prefix}/${path}`] = source
		}
		for (const path of dependency.inputs)
			inputs[path] = contracts.controlSha256(await readFile(path, 'utf8'))
		const summaries = new Map(
			contracts
				.parseControlCatalog(dependency.files['catalog.json'], dependency.manifest)
				.map((entry) => [`${entry.kind}:${entry.reference}`, entry]),
		)
		for (const entry of selectedPlugins) {
			const key = pluginDefinitionIndexKey(entry.definition)
			const name = entry.exportName
			const exportName = claimName(names, name, key, 'Plugin')
			const alias = (suffix: string) =>
				name === exportName ? name + suffix : `${name}${suffix} as ${exportName}${suffix}`
			const module = JSON.stringify(`./${prefix}/${entry.module}`)
			declarations += `\nexport { ${alias('')} } from ${module}\nexport type { ${pluginTypeSuffixes.map(alias).join(', ')} } from ${module}\n`
			catalog.push({
				...summaries.get(`plugin:${formatPluginDefinitionReference(entry.definition)}`)!,
				exportName,
			})
			definitions.push({ ...entry, module: 'index.mjs', exportName })
			definitionInputs[key] = [...dependency.inputs]
			knownPlugins.add(key)
		}
		for (const entry of selectedServices) {
			const key = pluginDefinitionIndexKey(entry.definition)
			const exportName = claimName(names, entry.exportName, key, 'Service')
			knownServices.add(key)
			const imported = `__Bundled_${contracts.controlSha256(key).slice(0, 24)}`
			declarations += `import type { ${entry.exportName}Instance as ${imported} } from ${JSON.stringify(`./${prefix}/${entry.module}`)}\nexport type ${exportName}Instance = ${imported}\nexport declare const ${exportName}: __BundledServiceDefinition<${exportName}Instance, ${JSON.stringify(entry.access)}>\n`
			catalog.push({
				...summaries.get(`service:${formatPluginDefinitionReference(entry.definition)}`)!,
				exportName,
			})
			services.push({ ...entry, module: 'index.mjs', exportName })
			definitionInputs[key] = [...dependency.inputs]
		}
	}
	if (!added) return base
	if (services.length > baseServiceCount) {
		declarations +=
			"\nimport type { ServiceDefinition as __BundledServiceDefinition } from '@pluxel/core'\n"
	}
	files['catalog.json'] = contracts.renderControlCatalog(catalog)
	files['index.d.mts'] = declarations
	files['index.mjs'] = contracts.renderPluginDescriptors(
		definitions.map((entry) => ({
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
				access: entry.access,
				contract: entry.contract,
			},
		})),
	)
	const unsigned = {
		format: contracts.PLUGIN_CONTROL_MANIFEST_FORMAT,
		compiler: base?.manifest.compiler ?? `typescript@${version}`,
		definitions,
		services,
		files: Object.entries(files)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([path, source]) => ({
				path,
				size: Buffer.byteLength(source),
				sha256: contracts.controlSha256(source),
			})),
	}
	const manifest = {
		...unsigned,
		snapshot: `sha256:${contracts.controlSha256(contracts.encodeControlData(unsigned))}`,
	}
	files['manifest.json'] = `${contracts.encodeControlData(manifest)}\n`
	contracts.verifyPluginControlMaterialSync(manifest, files, contracts.controlSha256)
	return {
		format: manifest.format,
		snapshot: manifest.snapshot,
		manifest,
		files,
		inputs,
		definitionInputs,
	}
}
