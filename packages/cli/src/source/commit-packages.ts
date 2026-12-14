import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
	existsSync,
	lstatSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
} from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { sourceChildEnvironment } from './execution'
import { discoverCheckoutRepository, sourceGitEnvironment } from './registry'
import { gitText } from './commit-index'
import type { ArchivePackage } from './archive'
import type { SourceWorkspacePlan, ResolvedSourceCheckout } from './plan'
import type { SourceWorkspacePackage } from './workspace'

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
interface GitSource {
	repository: string
	root: string
	commit: string
	changes: string | null
}

function gitState(root: string, env: NodeJS.ProcessEnv) {
	const commit = gitText(root, ['rev-parse', '--verify', 'HEAD'], env)
	const status = execFileSync(
		'git',
		[
			'-C',
			root,
			'status',
			'--porcelain=v1',
			'-z',
			'--no-renames',
			'--untracked-files=all',
			'--',
			'.',
			':(exclude).pluxel',
		],
		{ env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
	)
	const hash = createHash('sha256')
	for (const line of status.split('\0').filter(Boolean)) {
		const path = resolve(root, line.slice(3))
		const stat = lstatSync(path, { throwIfNoEntry: false })
		hash.update(line).update('\0')
		if (stat?.isFile()) hash.update(String(stat.mode & 0o777)).update(sha256(readFileSync(path)))
		else if (stat?.isSymbolicLink()) hash.update(readlinkSync(path))
		else if (stat?.isDirectory() && existsSync(resolve(path, '.git')))
			hash.update(JSON.stringify(gitState(path, env)))
		hash.update('\0')
	}
	return { commit, changes: status ? hash.digest('hex') : null }
}

export async function readSourceRevisions(plan: SourceWorkspacePlan) {
	const env = sourceGitEnvironment()
	const dirs = new Set([
		...plan.checkouts.map((checkout) => checkout.root),
		...plan.selectedPackages.map((pkg) => pkg.dir),
	])
	const byPath = new Map<string, GitSource>()
	const repos = new Map<string, GitSource>()
	for (const path of dirs) {
		const root = realpathSync(gitText(path, ['rev-parse', '--show-toplevel'], env))
		let entry = repos.get(root)
		if (!entry) {
			const repository = await discoverCheckoutRepository(root)
			if (!repository) throw new Error(`Git source has no origin: ${root}`)
			entry = { repository, root, ...gitState(root, env) }
			repos.set(root, entry)
		}
		byPath.set(path, entry)
	}
	return byPath
}

function pack(cwd: string, owner: ResolvedSourceCheckout, args: string[]) {
	return execFileSync('vp', ['pm', 'pack', '--json', ...args], {
		cwd,
		env: sourceChildEnvironment(owner.root),
		encoding: 'utf8',
		maxBuffer: 32 * 1024 * 1024,
		stdio: ['ignore', 'pipe', 'inherit'],
	})
}

function buildPackFingerprint(pkg: SourceWorkspacePackage, owner: ResolvedSourceCheckout) {
	// Arbitrary pack hooks and publishing from an alternate directory own their own inputs.
	// Always execute them rather than assuming that the ordinary pack list is exhaustive.
	const actual = JSON.parse(readFileSync(pkg.manifestPath, 'utf8'))
	if (
		['prepack', 'prepare', 'postpack'].some((name) => actual.scripts?.[name]) ||
		actual.publishConfig?.directory ||
		actual.bundleDependencies ||
		actual.bundledDependencies ||
		['.pnpmfile.cjs', '.pnpmfile.mjs'].some((name) => existsSync(join(owner.root, name)))
	)
		return undefined
	const result = JSON.parse(pack(pkg.dir, owner, ['--', '--dry-run'])) as {
		files: { path: string }[]
	}
	const hash = createHash('sha256').update(
		JSON.stringify([
			owner.workspace.rootManifest.packageManager,
			process.version,
			process.platform,
			process.arch,
			owner.workspace.packages.map((p) => [p.name, p.manifest.version]),
		]),
	)
	for (const name of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', '.npmrc']) {
		const path = join(owner.root, name)
		if (existsSync(path)) hash.update(name).update(sha256(readFileSync(path)))
	}
	for (const { path: name } of result.files.sort((a, b) => a.path.localeCompare(b.path))) {
		let path = resolve(pkg.dir, name)
		if (!path.startsWith(pkg.dir + sep)) throw new Error(`Invalid package file name: ${name}`)
		if (!existsSync(path) && /^licen[cs]e(?:\..*)?$/i.test(name)) path = join(owner.root, name)
		const stat = lstatSync(path, { throwIfNoEntry: false })
		// pnpm can inject a registry changelog or follow a bundled link.
		if (!stat?.isFile()) return undefined
		hash
			.update(name)
			.update('\0')
			.update(String(stat.mode & 0o777))
			.update(sha256(readFileSync(path)))
	}
	return hash.digest('hex')
}

export function exportSourcePackage(
	pkg: SourceWorkspacePackage,
	owner: ResolvedSourceCheckout,
	sources: Map<string, GitSource>,
	directory: string,
	previous: ArchivePackage | undefined,
	log: (...args: unknown[]) => void,
): ArchivePackage {
	const version = pkg.manifest.version
	if (!version)
		throw new Error(
			`Cannot archive ${pkg.name}: ${pkg.manifestPath} has no version${pkg.manifest.private ? ' (private workspace package)' : ''}. CI source archives require publishable versioned packages; keep unversioned packages on local Git source linking instead of fabricating a version.`,
		)
	const fingerprint = buildPackFingerprint(pkg, owner)
	let content: { file: string; sha256: string }
	if (
		fingerprint &&
		previous?.fingerprint === fingerprint &&
		existsSync(join(directory, previous.file)) &&
		sha256(readFileSync(join(directory, previous.file))) === previous.sha256
	) {
		content = { file: previous.file, sha256: previous.sha256 }
	} else {
		const out = join(directory, '.packing.tgz')
		log(`→ Packing ${pkg.name}@${version}`)
		pack(pkg.dir, owner, ['--out', out])
		const digest = sha256(readFileSync(out))
		const file = `${pkg.name.replace(/^@/, '').replaceAll('/', '+').slice(0, 120)}-${digest}.tgz`
		renameSync(out, join(directory, file))
		content = { file, sha256: digest }
		if (fingerprint && buildPackFingerprint(pkg, owner) !== fingerprint)
			throw new Error(`Package inputs changed during pack: ${pkg.dir}`)
	}
	const source = sources.get(pkg.dir)!
	const workspace = sources.get(owner.root)!
	return {
		name: pkg.name,
		version,
		...content,
		fingerprint: fingerprint ?? content.sha256,
		repository: source.repository,
		commit: source.commit,
		path: relative(source.root, pkg.dir).split(sep).join('/') || '.',
		dirty: Boolean(source.changes),
		worktreeSha256: source.changes,
		buildRepository: workspace.repository,
		buildCommit: workspace.commit,
		buildWorktreeSha256: workspace.changes,
	}
}

export function assertSourceRevisions(before: Map<string, GitSource>) {
	const env = sourceGitEnvironment()
	for (const source of new Set(before.values())) {
		const now = gitState(source.root, env)
		if (now.commit !== source.commit || now.changes !== source.changes)
			throw new Error(
				`Upstream changed during archive generation: ${source.root}. Review changes and retry.`,
			)
	}
}
