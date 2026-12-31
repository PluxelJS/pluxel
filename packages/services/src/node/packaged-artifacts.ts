import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { pluginDefinitionIndexKey, type PluginConstructor } from '@pluxel/core'
import { readLoadedPluginModule } from '@pluxel/host/internal'

type PackageOwner = NonNullable<ReturnType<typeof readLoadedPluginModule>>['package']
type Inventory = ReadonlyMap<string, string>

export function nodeArtifactRoot(owner: PackageOwner): string {
	const output = owner.manifest.pluxel?.artifactRoot
	if (typeof output !== 'string')
		throw new TypeError('[node] declared Node artifacts require artifactRoot')
	if (isAbsolute(output) || output.split(/[\\/]/).includes('..'))
		throw new TypeError('[node] artifactRoot must stay inside its package')
	return resolve(owner.root, output)
}

function isInside(root: string, path: string): boolean {
	const name = relative(root, path)
	return !isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep)
}

/** Every packaged path, including direct imports in a source host, uses this integrity check. */
export async function readNodeInventory(ownerRoot: string, output: string): Promise<Inventory> {
	const directory = resolve(output, 'artifacts/node')
	const root = await realpath(directory)
	if (!isInside(ownerRoot, root)) throw new TypeError('[node] artifactRoot escapes its package')
	const inventory = await realpath(resolve(root, 'pluxel-node-artifacts.json'))
	if (relative(root, inventory) !== 'pluxel-node-artifacts.json')
		throw new TypeError('[node] packaged Node inventory escapes its owner')
	const input = JSON.parse(await readFile(inventory, 'utf8')) as {
		version?: unknown
		artifacts?: unknown
	}
	if (input?.version !== 1 || !Array.isArray(input.artifacts))
		throw new TypeError(`[node] invalid packaged Node inventory: ${directory}`)
	const files = new Map<string, string>()
	for (const item of input.artifacts) {
		if (
			!item ||
			typeof item !== 'object' ||
			typeof item.key !== 'string' ||
			!/^node-[a-f0-9]{16}$/.test(item.key) ||
			item.file !== `${item.key}.mjs` ||
			typeof item.sha256 !== 'string' ||
			!/^[a-f0-9]{64}$/.test(item.sha256) ||
			files.has(item.key)
		)
			throw new TypeError(`[node] invalid packaged Node artifact record: ${directory}`)
		const path = await realpath(resolve(root, item.file))
		if (!isInside(root, path))
			throw new TypeError('[node] packaged Node artifact escapes its owner')
		if (
			createHash('sha256')
				.update(await readFile(path))
				.digest('hex') !== item.sha256
		)
			throw new TypeError(`[node] packaged Node artifact digest mismatch: ${item.key}`)
		files.set(item.key, path)
	}
	return files
}

/** Read and validate the declared loaded owners' Node inventories before any Plugin activates. */
export async function readLoadedNodeArtifacts(
	plugins: readonly PluginConstructor[],
): Promise<ReadonlyMap<string, Inventory>> {
	const owners = new Map<string, Inventory>()
	const inventories = new Map<string, Inventory>()
	for (const plugin of plugins) {
		const loaded = readLoadedPluginModule(plugin)
		if (!loaded || loaded.package.manifest.pluxel?.nodeArtifacts !== true) continue
		const output = nodeArtifactRoot(loaded.package)
		let artifacts = inventories.get(output)
		if (!artifacts) {
			artifacts = await readNodeInventory(loaded.package.root, output)
			inventories.set(output, artifacts)
		}
		owners.set(pluginDefinitionIndexKey(plugin.definitionAddress()), artifacts)
	}
	return owners
}
