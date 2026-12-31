import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { unpackTar } from 'modern-tar'
import YAML from 'yaml'
import {
	collectManifestDependencyNames,
	scanSourceWorkspace,
	type SourcePackageManifest,
} from './workspace'

export interface ArchivePackage {
	name: string
	version: string
	file: string
	sha256: string
	repository: string
	commit: string
	path: string
	fingerprint: string
	dirty?: boolean
	[key: string]: unknown
}
export interface ArchiveManifest {
	version: 1
	packages: ArchivePackage[]
	inputs: Record<string, string>
	members: string[]
	patterns: string[]
	directories: string[]
	lockSha256: string
	singletons: Record<string, string>
}
type LockedEdge = { specifier: string; version: string }
type Importer = Partial<
	Record<'dependencies' | 'optionalDependencies' | 'devDependencies', Record<string, LockedEdge>>
>
type Snapshot = {
	dependencies?: Record<string, string>
	optionalDependencies?: Record<string, string>
}
type Lock = {
	importers: Record<string, Importer>
	packages?: Record<
		string,
		{ resolution?: { integrity?: string; tarball?: string; directory?: string }; version?: string }
	>
	snapshots?: Record<string, Snapshot>
}
const require = createRequire(import.meta.url)
const hookFile = join(
	dirname(require.resolve('@pluxel/cli/package.json')),
	'bin/source-pnpmfile.cjs',
)
const hook = require(hookFile) as {
	parseArchiveManifest(text: string): ArchiveManifest
	checkArchive(root: string, index?: boolean): ArchiveManifest
	directoryFiles(root: string, dir: string): string[]
}
export const parseArchiveManifest = hook.parseArchiveManifest
export function archivePnpmfileContents() {
	return readFileSync(hookFile, 'utf8')
}

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const sections = ['dependencies', 'optionalDependencies', 'devDependencies'] as const
const archiveDir = '.ci/pluxel'
const posix = (path: string) => path.split(sep).join('/')
const lockFile = 'pnpm-lock.yaml'

async function collectInputs(root: string, materializeLocalInput?: (relativePath: string) => void) {
	const ws = await scanSourceWorkspace(root)
	const workspaceConfig = existsSync(join(root, 'pnpm-workspace.yaml'))
		? YAML.parse(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'))
		: {}
	const patterns: string[] = workspaceConfig?.packages ?? []
	const members = [
		...new Set(['.', ...ws.packages.map((p) => posix(relative(root, p.dir)) || '.')]),
	].sort()
	const files = new Set<string>([
		lockFile,
		'.pnpmfile.cjs',
		...members.map((m) => posix(join(m, 'package.json'))),
	])
	const directories = new Set<string>()
	function addPath(path: string) {
		const rel = posix(relative(root, path))
		if (
			!rel ||
			rel.startsWith('../') ||
			isAbsolute(rel) ||
			rel.split('/').some((p) => ['node_modules', '.git', '.ci', '.pluxel'].includes(p))
		)
			throw new Error('Local archive input must be contained in the committed application: ' + path)
		materializeLocalInput?.(rel)
		if (lstatSync(path).isDirectory()) {
			directories.add(rel)
			for (const f of hook.directoryFiles(root, rel)) files.add(f)
		} else files.add(rel)
	}
	for (const path of [
		'.npmrc',
		'pluxel.sources.jsonc',
		'pnpm-workspace.yaml',
		'pluxel.pnpmfile.cjs',
	])
		if (existsSync(join(root, path))) files.add(path)
	if (existsSync(join(root, '.pnpmfile.mjs')))
		throw new Error(
			'Archive installation requires the committed .pnpmfile.cjs hook; conflicting .pnpmfile.mjs',
		)
	for (const m of members) {
		const p = JSON.parse(
			readFileSync(join(root, m, 'package.json'), 'utf8'),
		) as SourcePackageManifest
		for (const spec of Object.values({
			...p.dependencies,
			...p.devDependencies,
			...p.optionalDependencies,
			...p.peerDependencies,
		}))
			if (spec.startsWith('file:') || spec.startsWith('link:'))
				addPath(resolve(root, m, spec.slice(5)))
	}
	for (const patch of Object.values(workspaceConfig?.patchedDependencies ?? {})) {
		if (typeof patch !== 'string')
			throw new TypeError('Unsupported patchedDependencies entry: ' + JSON.stringify(patch))
		addPath(resolve(root, patch))
	}
	for (const configs of [
		workspaceConfig?.catalog,
		...Object.values(workspaceConfig?.catalogs ?? {}),
		workspaceConfig?.overrides,
	]) {
		for (const spec of Object.values(configs ?? {}))
			if (typeof spec === 'string' && (spec.startsWith('file:') || spec.startsWith('link:')))
				addPath(resolve(root, spec.slice(5)))
	}
	const inputs: Record<string, string> = {}
	for (const file of [...files].sort()) {
		const path = join(root, file)
		if (!lstatSync(path).isFile() || realpathSync(path) !== join(realpathSync(root), file))
			throw new Error('Expected regular archive input: ' + file)
		inputs[file] = hash(readFileSync(path))
	}
	return { members, patterns, inputs, directories: [...directories].sort() }
}

function decodeLock(root: string): Lock {
	return YAML.parse(readFileSync(join(root, lockFile), 'utf8'), { uniqueKeys: true })
}

// Importer specifiers and link: targets stay relative to each workspace member. pnpm
// stores file: resolution paths, including those in peer contexts, relative to the lock.
function rebaseDevelopmentLock(lock: Lock): Lock {
	const toArchive = (file: string) => posix(normalize(join('../..', file)))
	const ref = (id: string) =>
		id.replaceAll(
			/(^|@)file:([^()]+)/g,
			(_match, prefix: string, file: string) => prefix + 'file:' + toArchive(file),
		)
	const importers: Lock['importers'] = {}
	for (const [id, importer] of Object.entries(lock.importers)) {
		for (const section of sections)
			for (const edge of Object.values(importer[section] ?? {})) edge.version = ref(edge.version)
		importers[toArchive(id)] = importer
	}
	lock.importers = importers
	if (lock.packages) {
		lock.packages = Object.fromEntries(
			Object.entries(lock.packages).map(([id, pkg]) => {
				if (pkg.resolution?.directory)
					pkg.resolution.directory = toArchive(pkg.resolution.directory)
				if (pkg.resolution?.tarball?.startsWith('file:'))
					pkg.resolution.tarball = ref(pkg.resolution.tarball)
				return [ref(id), pkg]
			}),
		)
	}
	if (lock.snapshots) {
		lock.snapshots = Object.fromEntries(
			Object.entries(lock.snapshots).map(([id, snapshot]) => {
				for (const deps of [snapshot.dependencies, snapshot.optionalDependencies]) {
					for (const [name, version] of Object.entries(deps ?? {})) deps![name] = ref(version)
				}
				return [ref(id), snapshot]
			}),
		)
	}
	return lock
}

function depKey(name: string, ref: string, lock: Lock) {
	if (lock.snapshots?.[name + '@' + ref]) return name + '@' + ref
	if (lock.snapshots?.[ref]) return ref // npm alias, already includes the target name
	return undefined
}
function assertSharedResolutions(dev: Lock, ci: Lock, managed: Set<string>) {
	const visited = new Set<string>()
	function compare(name: string, a: string, b: string | undefined, chain: string) {
		if (managed.has(name) || a.startsWith('link:')) return
		const dv = a.split('(')[0]
		const cv = b?.split('(')[0]
		if (dv !== cv)
			throw new Error(
				'CI lock changes application resolution ' +
					chain +
					': expected ' +
					a +
					', got ' +
					String(b),
			)
		const dk = depKey(name, a, dev),
			ck = b && depKey(name, b, ci)
		if (!dk || !ck) return
		const di = dev.packages?.[dk.split('(')[0]]?.resolution
		const ciRes = ci.packages?.[ck.split('(')[0]]?.resolution
		if (
			di?.integrity !== ciRes?.integrity ||
			(!a.startsWith('file:') && di?.tarball !== ciRes?.tarball)
		)
			throw new Error('CI lock changes package source/integrity for ' + chain)
		const key = dk + '\0' + ck
		if (visited.has(key)) return
		visited.add(key)
		const old = dev.snapshots![dk],
			current = ci.snapshots![ck]
		for (const [child, ref] of Object.entries({
			...old.dependencies,
			...old.optionalDependencies,
		})) {
			// An optional peer can acquire a provider in a packed peer context.
			if (
				a !== b &&
				!Object.hasOwn(current.dependencies ?? {}, child) &&
				!Object.hasOwn(current.optionalDependencies ?? {}, child)
			)
				continue
			compare(
				child,
				ref,
				current.dependencies?.[child] ?? current.optionalDependencies?.[child],
				chain + ' → ' + child,
			)
		}
	}
	for (const [id, old] of Object.entries(dev.importers)) {
		const current = ci.importers[id]
		if (!current) throw new Error('CI lock missing application importer ' + id)
		for (const section of sections)
			for (const [name, edge] of Object.entries(old[section] ?? {}))
				compare(name, edge.version, current[section]?.[name]?.version, id + ' → ' + name)
	}
}

function assertLockedArchives(dir: string, lock: Lock, packages: ArchivePackage[]) {
	for (const p of packages) {
		const tar = 'file:' + p.file
		const record = lock.packages?.[p.name + '@' + tar]
		const integrity =
			'sha512-' +
			createHash('sha512')
				.update(readFileSync(join(dir, p.file)))
				.digest('base64')
		if (
			record?.resolution?.tarball !== tar ||
			record.resolution.integrity !== integrity ||
			record.version !== p.version
		)
			throw new Error(
				'CI lock does not resolve ' +
					p.name +
					' to ' +
					tar +
					' at version ' +
					p.version +
					' and its actual integrity',
			)
		const unexpected = Object.keys(lock.packages ?? {}).find(
			(key) => key.startsWith(p.name + '@') && key !== p.name + '@' + tar,
		)
		if (unexpected)
			throw new Error('Unexpected alternate source in CI lock for ' + p.name + ': ' + unexpected)
	}
}

/** root is a disposable mirror of the staged app. Never point pnpm at the live development tree. */
export async function writeArchiveLock(
	root: string,
	packages: ArchivePackage[],
	singletons: Record<string, string> = {},
	materializeLocalInput?: (relativePath: string) => void,
): Promise<ArchiveManifest> {
	const dir = join(root, archiveDir)
	mkdirSync(dir, { recursive: true })
	const path = join(dir, 'manifest.json'),
		ciLock = join(dir, lockFile)
	const previous = existsSync(path) ? parseArchiveManifest(readFileSync(path, 'utf8')) : undefined
	const input = await collectInputs(root, materializeLocalInput)
	const manifest: ArchiveManifest = {
		version: 1,
		...input,
		packages,
		singletons,
		lockSha256: previous?.lockSha256 ?? '0'.repeat(64),
	}
	const write = () => {
		const body = JSON.stringify(manifest, null, 2) + '\n'
		parseArchiveManifest(body)
		writeFileSync(path, body)
	}
	const refs = (ps: ArchivePackage[]) =>
		Object.fromEntries(ps.map((p) => [p.name, [p.file, p.version, p.sha256]]))
	if (
		previous &&
		isDeepStrictEqual(input.inputs, previous.inputs) &&
		isDeepStrictEqual(singletons, previous.singletons) &&
		isDeepStrictEqual(refs(packages), refs(previous.packages)) &&
		existsSync(ciLock) &&
		hash(readFileSync(ciLock)) === previous.lockSha256
	) {
		write()
		hook.checkArchive(root)
		return manifest
	}
	const dev = rebaseDevelopmentLock(decodeLock(root))
	writeFileSync(ciLock, YAML.stringify(dev, { lineWidth: 0 }))
	manifest.lockSha256 = hash(readFileSync(ciLock))
	write()
	await new Promise<void>((done, fail) => {
		const env = { ...process.env, PLUXEL_SOURCE_MODE: 'archive', PNPM_CONFIG_WORKSPACE_DIR: root }
		const child = spawn('vp', ['install', '--lockfile-only', '--no-frozen-lockfile'], {
			cwd: root,
			env,
			stdio: 'inherit',
		})
		child.once('error', fail)
		child.once('exit', (code, signal) =>
			code === 0
				? done()
				: fail(new Error('vp install --lockfile-only failed: ' + (signal ?? code))),
		)
	})
	const ci = decodeLock(dir)
	assertSharedResolutions(
		dev,
		ci,
		new Set([...packages.map((p) => p.name), ...Object.keys(singletons)]),
	)
	assertLockedArchives(dir, ci, packages)
	manifest.lockSha256 = hash(readFileSync(ciLock))
	write()
	hook.checkArchive(root)
	return manifest
}

export async function archiveDoctor(root: string, log: (line: string) => void) {
	const manifest = hook.checkArchive(root)
	const dir = join(root, archiveDir)
	const lock = decodeLock(dir)
	assertLockedArchives(dir, lock, manifest.packages)
	const store = realpathSync(join(dir, 'node_modules/.pnpm')) + sep
	const packages = new Map(manifest.packages.map((p) => [p.name, p]))
	const instances = new Set<string>()
	const found = new Set<string>()
	const singletonPaths = new Map<string, string>()
	const queue = manifest.members.map((member) => ({ path: join(root, member), app: true }))
	for (let i = 0; i < queue.length; i++) {
		const owner = queue[i]
		const pkg = JSON.parse(
			readFileSync(join(owner.path, 'package.json'), 'utf8'),
		) as SourcePackageManifest & { peerDependenciesMeta?: Record<string, { optional?: boolean }> }
		for (const name of collectManifestDependencyNames(pkg, { includeDev: owner.app })) {
			const p = packages.get(name),
				singleton = manifest.singletons[name]
			if (!p && !singleton) continue
			// Follow Node's real lookup order, including a package's nested node_modules.
			const search = createRequire(join(owner.path, 'package.json')).resolve.paths(name) ?? []
			const local =
				search
					.map((path) => join(path, name))
					.find((path) => existsSync(join(path, 'package.json'))) ??
				join(owner.path, 'node_modules', name)
			if (
				!existsSync(local) &&
				(pkg.optionalDependencies?.[name] || pkg.peerDependenciesMeta?.[name]?.optional)
			)
				continue
			if (!existsSync(local))
				throw new Error('Missing ' + name + ' from ' + owner.path + ': expected ' + local)
			const physical = realpathSync(local)
			const actual = JSON.parse(readFileSync(join(physical, 'package.json'), 'utf8'))
			if (
				!physical.startsWith(store) ||
				actual.name !== name ||
				actual.version !== (p?.version ?? singleton)
			)
				throw new Error(
					'Archive source mismatch for ' +
						name +
						' from ' +
						owner.path +
						': ' +
						physical +
						' (' +
						actual.version +
						')',
				)
			if (singleton) {
				const previous = singletonPaths.get(name)
				if (previous && previous !== physical)
					throw new Error(
						'Archive singleton ' + name + ' resolves to both ' + previous + ' and ' + physical,
					)
				singletonPaths.set(name, physical)
			}
			if (!p || instances.has(physical)) continue
			instances.add(physical)
			found.add(name)
			const entries = await unpackTar(gunzipSync(readFileSync(join(dir, p.file))))
			for (const { header, data } of entries) {
				if (!data) continue
				const rel = header.name.replace(/^package\//, '')
				const installed = resolve(physical, rel)
				if (
					!installed.startsWith(physical + sep) ||
					!header.name.startsWith('package/') ||
					!readFileSync(installed).equals(data)
				)
					throw new Error(
						'Archive bytes differ for ' + name + ' from ' + owner.path + ' at ' + installed,
					)
			}
			queue.push({ path: physical, app: false })
			log(name + '@' + p.version + ' ' + physical + ' (' + p.commit + ', sha256:' + p.sha256 + ')')
		}
	}
	for (const p of packages.values())
		if (!found.has(p.name)) log('No installed consumer on this platform: ' + p.name)
}
