import { execFile as execFileCallback } from 'node:child_process'
import {
	access,
	cp,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { parse, stringify } from 'yaml'

const execFile = promisify(execFileCallback)
const repositoryRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies']
const ALL_DEPENDENCY_FIELDS = [...DEPENDENCY_FIELDS, 'devDependencies']
const SKIP_STAGE_ENTRIES = new Set(['node_modules', '.pluxel', '.git', '.turbo', 'tests', 'src'])

export const PREPACKED_TARBALL_DIR_ENV = 'PLUXEL_RELEASE_TARBALL_DIR'
export const PREPACKED_MANIFEST_FILE = 'manifest.json'

/**
 * Read the pre-packed tarball manifest from `PLUXEL_RELEASE_TARBALL_DIR` (or an explicit directory).
 * Returns `null` when no directory is configured; fails loudly if the manifest is missing or malformed.
 */
export async function readPrepackedManifest(dir = process.env[PREPACKED_TARBALL_DIR_ENV]) {
	if (!dir || dir.trim() === '') return null
	const resolvedDir = resolve(dir)
	const manifestPath = join(resolvedDir, PREPACKED_MANIFEST_FILE)
	let raw
	try {
		raw = await readFile(manifestPath, 'utf8')
	} catch (cause) {
		throw new Error(
			`${PREPACKED_TARBALL_DIR_ENV} is set to ${resolvedDir}, but ${manifestPath} could not be read`,
			{ cause },
		)
	}
	let parsed
	try {
		parsed = JSON.parse(raw)
	} catch (cause) {
		throw new Error(`Invalid JSON in prepacked tarball manifest ${manifestPath}`, { cause })
	}
	if (
		!parsed ||
		typeof parsed !== 'object' ||
		!parsed.packages ||
		typeof parsed.packages !== 'object' ||
		Array.isArray(parsed.packages)
	) {
		throw new Error(
			`Invalid prepacked tarball manifest ${manifestPath}: expected { packages: { [name]: filename } }`,
		)
	}
	return { dir: resolvedDir, manifestPath, manifest: parsed }
}

/**
 * Resolve one pre-packed tarball path from `PLUXEL_RELEASE_TARBALL_DIR`.
 * Returns `null` when `PLUXEL_RELEASE_TARBALL_DIR` is unset; throws if the requested package is missing.
 */
export async function resolvePrepackedTarball(
	packageName,
	{ dir = process.env[PREPACKED_TARBALL_DIR_ENV] } = {},
) {
	const prepacked = await readPrepackedManifest(dir)
	if (!prepacked) return null
	const filename = prepacked.manifest.packages[packageName]
	if (typeof filename !== 'string' || filename.length === 0) {
		const available = Object.keys(prepacked.manifest.packages).sort().join(', ')
		throw new Error(
			`Package "${packageName}" is missing from prepacked tarball manifest ${prepacked.manifestPath} (available: ${available || '<none>'})`,
		)
	}
	const tarballPath = resolve(prepacked.dir, filename)
	try {
		await access(tarballPath)
	} catch (cause) {
		throw new Error(
			`Prepacked tarball for "${packageName}" declared in ${prepacked.manifestPath} does not exist at ${tarballPath}`,
			{ cause },
		)
	}
	return tarballPath
}

/** Resolve one framework or vendor package root directly without scanning sibling plugins/projects. */
function packageDirectoryForName(name, root = repositoryRoot) {
	if (name.startsWith('@pluxel/')) return resolve(root, 'packages', name.slice('@pluxel/'.length))
	if (name === 'valibot-form') return resolve(root, 'packages', 'valibot-form')
	if (name === 'eventure') return resolve(root, 'vendor', 'eventure')
	if (name === '@pluxel-internal/pncat') return resolve(root, 'vendor', 'pncat')
	if (name.startsWith('@worksplit/')) {
		return resolve(root, 'vendor/split-like-vscode/packages', name.slice('@worksplit/'.length))
	}
	return undefined
}

async function readLocalPackage(name, root = repositoryRoot) {
	const packageRoot = packageDirectoryForName(name, root)
	if (!packageRoot) return undefined
	const raw = await readFile(join(packageRoot, 'package.json'), 'utf8').catch(() => undefined)
	if (raw === undefined) return undefined
	const manifest = JSON.parse(raw)
	if (manifest.name !== name) return undefined
	return { name, packageRoot, manifest }
}

/**
 * Compute the transitive publish closure for local framework/vendor packages without reading
 * unrelated plugins/** or projects/** manifests.
 */
export async function resolveLocalPublishClosure(names, { root = repositoryRoot } = {}) {
	const selected = new Map()
	const queue = [...names]
	while (queue.length > 0) {
		const name = queue.shift()
		if (selected.has(name)) continue
		const entry = await readLocalPackage(name, root)
		if (!entry) throw new Error(`Unknown local publish package: ${name}`)
		selected.set(name, entry)
		for (const field of DEPENDENCY_FIELDS) {
			for (const [dep, spec] of Object.entries(entry.manifest[field] ?? {})) {
				if (typeof spec !== 'string' || !spec.startsWith('workspace:')) continue
				if (selected.has(dep)) continue
				const depEntry = await readLocalPackage(dep, root)
				if (depEntry) queue.push(dep)
			}
		}
	}
	return [...selected.values()].sort((a, b) => a.name.localeCompare(b.name))
}

async function mapLimit(items, limit, fn) {
	const results = Array.from({ length: items.length })
	let index = 0
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (index < items.length) {
			const current = index++
			results[current] = await fn(items[current], current)
		}
	})
	await Promise.all(workers)
	return results
}

/**
 * Pack local packages in an isolated temporary pnpm workspace (in parallel) so `pnpm pack`
 * resolves `workspace:` and `catalog:` specs without touching root sibling manifests.
 */
export async function packLocalPackages(
	names,
	{
		outDir,
		includeClosure = true,
		concurrency = 4,
		root = repositoryRoot,
		usePrepacked = true,
		tarballName = (manifest) => `${manifest.name.replace(/^@/, '').replaceAll('/', '-')}.tgz`,
	},
) {
	const closure = await resolveLocalPublishClosure(names, { root })
	const targets = includeClosure ? closure : closure.filter((entry) => names.includes(entry.name))
	if (usePrepacked) {
		const prepacked = await readPrepackedManifest()
		if (prepacked) {
			return Promise.all(
				targets.map(async (entry) => ({
					...entry,
					tarball: await resolvePrepackedTarball(entry.name, { dir: prepacked.dir }),
				})),
			)
		}
	}
	const stage = await mkdtemp(join(tmpdir(), 'pluxel-pack-stage-'))
	try {
		await mkdir(outDir, { recursive: true })
		const workspaceSource = await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8')
		const workspace = parse(workspaceSource)
		workspace.packages = ['packages/*']
		await writeFile(join(stage, 'pnpm-workspace.yaml'), stringify(workspace))
		await writeFile(
			join(stage, 'package.json'),
			JSON.stringify({ name: 'pack-stage', private: true }),
		)

		const targetNames = new Set(targets.map((entry) => entry.name))
		const allStaged = new Map(closure.map((entry) => [entry.name, entry]))
		// Also stage manifest-only stubs for workspace:* devDependencies so pnpm pack resolves them.
		for (const entry of targets) {
			for (const field of ALL_DEPENDENCY_FIELDS) {
				for (const [dep, spec] of Object.entries(entry.manifest[field] ?? {})) {
					if (typeof spec !== 'string' || !spec.startsWith('workspace:')) continue
					if (allStaged.has(dep)) continue
					const depEntry = await readLocalPackage(dep, root)
					if (depEntry) allStaged.set(dep, depEntry)
				}
			}
		}
		const stagedDirs = new Map()
		await mapLimit([...allStaged.values()], concurrency, async (entry) => {
			const slug = entry.name.replace(/^@/, '').replaceAll('/', '__')
			const stagedDir = join(stage, 'packages', slug)
			await mkdir(stagedDir, { recursive: true })
			if (!targetNames.has(entry.name)) {
				// Stub-only members only need package.json so pnpm resolves workspace:* versions.
				await cp(join(entry.packageRoot, 'package.json'), join(stagedDir, 'package.json'))
				stagedDirs.set(entry.name, stagedDir)
				return
			}
			const entries = await readdir(entry.packageRoot)
			await Promise.all(
				entries
					.filter((item) => !SKIP_STAGE_ENTRIES.has(item))
					.map((item) =>
						cp(join(entry.packageRoot, item), join(stagedDir, item), { recursive: true }),
					),
			)
			stagedDirs.set(entry.name, stagedDir)
		})

		const packed = await mapLimit(targets, concurrency, async (entry) => {
			const cwd = stagedDirs.get(entry.name)
			// Link workspace:* deps to their staged package manifests so pnpm pack resolves versions without pnpm install.
			for (const field of ALL_DEPENDENCY_FIELDS) {
				for (const [dep, spec] of Object.entries(entry.manifest[field] ?? {})) {
					if (typeof spec !== 'string' || !spec.startsWith('workspace:')) continue
					const depDir = stagedDirs.get(dep)
					if (!depDir) continue
					const linkPath = join(cwd, 'node_modules', dep)
					await mkdir(dirname(linkPath), { recursive: true })
					await symlink(depDir, linkPath, 'junction').catch(() => {})
				}
			}
			const tarball = join(outDir, tarballName(entry.manifest))
			try {
				await execFile('pnpm', ['pack', '--out', tarball], {
					cwd,
					env: {
						...process.env,
						PNPM_CONFIG_WORKSPACE_DIR: stage,
						// Packages are already built before packing; skip prepack/prepare build hooks in the isolated stage.
						PNPM_CONFIG_IGNORE_SCRIPTS: 'true',
					},
					timeout: 120_000,
					maxBuffer: 4 * 1024 * 1024,
				})
			} catch (cause) {
				const error = cause
				throw new Error(`${error.message}\n${error.stdout ?? ''}\n${error.stderr ?? ''}`, {
					cause,
				})
			}
			return { ...entry, tarball }
		})

		return packed
	} finally {
		await rm(stage, { recursive: true, force: true })
	}
}
