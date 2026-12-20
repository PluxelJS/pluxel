import { access, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { DevClientError, resolveDevRoot, selectDevInstance, type DevInstance } from './dev'
import { checkAbort } from './signal'

// eslint-disable-next-line no-control-regex -- Configuration metadata must not contain control characters.
const controlCharacters = /[\u0000-\u001f\u007f]/
const object = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value)

export type DevSelection = { root?: string; profile?: string; instance?: string }
export type DevProject = Readonly<{
	workspace: string
	root: string
	profile?: string
}>

function invalid(message: string): never {
	throw new DevClientError('invalid_project', message)
}

async function exists(path: string): Promise<boolean> {
	try {
		await access(path)
		return true
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
		throw error
	}
}

function parseRelativeRoot(value: unknown, label: string): string {
	if (typeof value !== 'string' || !value.trim() || controlCharacters.test(value))
		invalid(`${label} must be a nonempty relative path without control characters`)
	if (isAbsolute(value)) invalid(`${label} must be relative to this package`)
	return value
}

async function resolveTargetRoot(
	directory: string,
	relativeRoot: string,
	label: string,
): Promise<string> {
	const root = await resolveDevRoot(resolve(directory, relativeRoot))
	const path = relative(directory, root)
	if (path === '..' || path.startsWith('../') || path.startsWith('..\\') || isAbsolute(path))
		invalid(`${label} must stay inside the declaring package`)
	return root
}

async function resolveDeclaredDev(
	directory: string,
	manifest: string,
	dev: unknown,
	selectedProfile: string | undefined,
): Promise<DevProject> {
	if (typeof dev === 'string') {
		const relativeRoot = parseRelativeRoot(dev, `${manifest}: pluxel.dev`)
		if (selectedProfile !== undefined)
			invalid(`${manifest}: pluxel.dev declares a single root; do not pass --profile`)
		const root = await resolveTargetRoot(directory, relativeRoot, `${manifest}: pluxel.dev`)
		return { workspace: directory, root }
	}
	if (!object(dev) || Object.keys(dev).length === 0)
		invalid(`${manifest}: pluxel.dev must be a relative root string or a map of named roots`)
	const names = Object.keys(dev).filter((name) => name !== 'default')
	if (names.length === 0) invalid(`${manifest}: pluxel.dev must contain at least one named root`)
	if (
		dev.default !== undefined &&
		(typeof dev.default !== 'string' || !names.includes(dev.default))
	)
		invalid(`${manifest}: pluxel.dev.default must name an existing profile`)
	for (const [name, target] of Object.entries(dev)) {
		if (name === 'default') continue
		const label = `${manifest}: pluxel.dev.${name}`
		if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) invalid(`${label}: invalid profile name`)
		parseRelativeRoot(target, label)
	}
	const profile =
		selectedProfile ??
		(dev.default as string | undefined) ??
		(names.length === 1 ? names[0] : undefined)
	if (!profile) invalid(`Choose a profile from: ${names.join(', ')}`)
	if (!names.includes(profile))
		invalid(`Unknown dev profile ${profile}; choose from: ${names.join(', ')}`)
	const root = await resolveTargetRoot(
		directory,
		dev[profile] as string,
		`${manifest}: pluxel.dev.${profile}`,
	)
	return { workspace: directory, root, profile }
}

/**
 * Resolve the target Vite dev console root.
 *
 * - When `root` is omitted or `profile` is specified, walk upward from `start` to the nearest
 *   `package.json` declaring `pluxel.dev`, stopping at the nearest `.git` / `pnpm-workspace.yaml`.
 * - When `root` is provided explicitly without `profile`, check `root/package.json` itself for
 *   `pluxel.dev`, and otherwise treat `root` directly as the authoritative Vite root (never
 *   hijacked by an ancestor `pluxel.dev`).
 */
export async function resolveDevProject(options: {
	root?: string
	profile?: string
}): Promise<DevProject> {
	const start = await resolveDevRoot(resolve(options.root ?? process.cwd()))
	const explicitRootOnly = options.root !== undefined && options.profile === undefined
	let directory = start
	let nearestPackage: string | undefined
	for (;;) {
		const manifest = resolve(directory, 'package.json')
		if (await exists(manifest)) {
			nearestPackage ??= directory
			if (!explicitRootOnly || directory === start) {
				let value: unknown
				try {
					value = JSON.parse(await readFile(manifest, 'utf8'))
				} catch {
					invalid(`Cannot read package.json at ${directory}`)
				}
				if (object(value) && object(value.pluxel) && 'dev' in value.pluxel) {
					return resolveDeclaredDev(directory, manifest, value.pluxel.dev, options.profile)
				}
			}
		}
		if (
			(await exists(resolve(directory, '.git'))) ||
			(await exists(resolve(directory, 'pnpm-workspace.yaml')))
		)
			break
		const parent = dirname(directory)
		if (parent === directory) break
		directory = parent
	}
	if (options.profile !== undefined) invalid(`No pluxel.dev profiles found from ${start}`)
	const root = options.root === undefined ? (nearestPackage ?? start) : start
	return { workspace: nearestPackage ?? start, root }
}

export async function resolveDevSelection(options: DevSelection): Promise<{
	root: string
	instance: string | undefined
	project: DevProject
}> {
	const project = await resolveDevProject(options)
	return {
		root: project.root,
		instance: options.instance,
		project,
	}
}

export async function connectDevProject(
	options: DevSelection,
	signal?: AbortSignal,
): Promise<DevInstance> {
	checkAbort(signal)
	const selection = await resolveDevSelection(options)
	return selectDevInstance({ ...selection, signal })
}
