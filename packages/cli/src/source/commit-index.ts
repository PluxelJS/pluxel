import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
	closeSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { parseArchiveManifest } from './archive'
import { sourceGitEnvironment } from './registry'

const archiveDirectory = '.ci/pluxel'
const manifestPath = `${archiveDirectory}/manifest.json`
const lockPath = `${archiveDirectory}/pnpm-lock.yaml`

export function gitText(root: string, args: string[], env = process.env) {
	return execFileSync('git', ['-C', root, ...args], {
		env,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
	}).trimEnd()
}

export function stageApplication(root: string) {
	gitText(root, ['add', '-A', '--', '.', `:(exclude,literal)${archiveDirectory}`])
}

type IndexEntry = { mode: string; oid: string; repoRoot: string }

function treeEntries(
	root: string,
	tree: string,
	options: {
		expandSubmodules?: boolean
		repoRoot?: string
		prefix?: string
		entries?: Map<string, IndexEntry>
	} = {},
): Map<string, IndexEntry> {
	const { expandSubmodules = false, repoRoot = root, prefix = '', entries = new Map() } = options
	const env = repoRoot === root ? process.env : sourceGitEnvironment()
	const list = execFileSync('git', ['-C', repoRoot, 'ls-tree', '-rz', '--full-tree', tree], {
		env,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
	})
	for (const item of list.split('\0')) {
		if (!item) continue
		const tab = item.indexOf('\t')
		const [mode, , oid] = item.slice(0, tab).split(' ')
		const relPath = item.slice(tab + 1)
		const fullPath = prefix ? `${prefix}/${relPath}` : relPath
		if (mode === '160000' && expandSubmodules) {
			const subRoot = resolve(root, fullPath)
			if (!existsSync(subRoot))
				throw new Error(
					`Staged Git submodule is unavailable at ${fullPath} (${oid}). Initialize it and retry.`,
				)
			treeEntries(root, oid, {
				expandSubmodules: true,
				repoRoot: subRoot,
				prefix: fullPath,
				entries,
			})
			continue
		}
		entries.set(fullPath, { mode, oid, repoRoot })
	}
	return entries
}

/** Pin the complete index tree, including business changes unrelated to the package graph. */
export function readCommitIndex(root: string) {
	const tree = gitText(root, ['write-tree'])
	const prefix = gitText(root, ['rev-parse', '--show-prefix']).replace(/\/$/, '')
	const appTree = prefix ? `${tree}:${prefix}` : tree
	return { tree, prefix, entries: treeEntries(root, appTree, { expandSubmodules: true }) }
}
type CommitIndex = ReturnType<typeof readCommitIndex>

/** Use immutable Git blobs. Checkout filters and unstaged changes cannot alter dependency inputs. */
export function materializeCommitIndex(root: string, index: CommitIndex, target: string) {
	const initialInputs = new Set([
		'pnpm-workspace.yaml',
		'pnpm-lock.yaml',
		'pluxel.sources.jsonc',
		'.npmrc',
		'.pnpmfile.cjs',
		'.pnpmfile.mjs',
		'pluxel.pnpmfile.cjs',
		manifestPath,
		lockPath,
	])
	const copied = new Set<string>()
	function write(name: string) {
		if (copied.has(name)) return
		const entry = index.entries.get(name)
		if (!entry) return
		const { mode, oid, repoRoot } = entry
		const path = resolve(target, name)
		if (!path.startsWith(target + sep)) throw new Error(`Invalid Git path: ${name}`)
		if (mode !== '100755' && mode !== '100644')
			throw new Error(`Expected regular indexed installation input: ${name} (mode ${mode})`)
		mkdirSync(dirname(path), { recursive: true })
		const fd = openSync(path, 'wx', mode === '100755' ? 0o755 : 0o644)
		try {
			const env = repoRoot === root ? process.env : sourceGitEnvironment()
			execFileSync('git', ['-C', repoRoot, 'cat-file', 'blob', oid], {
				env,
				stdio: ['ignore', fd, 'pipe'],
			})
			copied.add(name)
		} finally {
			closeSync(fd)
		}
	}
	for (const name of index.entries.keys())
		if (initialInputs.has(name) || basename(name) === 'package.json') write(name)
	const prior = readCandidateManifest(target)
	for (const pkg of prior?.packages ?? []) write(`${archiveDirectory}/${pkg.file}`)
	// Patches and local directory dependencies are discovered from those indexed manifests.
	return (relativePath: string) => {
		if (index.entries.has(relativePath)) write(relativePath)
		else
			for (const name of index.entries.keys()) if (name.startsWith(relativePath + '/')) write(name)
	}
}

export function readCandidateManifest(root: string) {
	const path = join(root, manifestPath)
	return existsSync(path) ? parseArchiveManifest(readFileSync(path, 'utf8')) : undefined
}

function worktreeOid(root: string, name: string) {
	const path = resolve(root, name)
	const stat = lstatSync(path, { throwIfNoEntry: false })
	if (!stat) return undefined
	if (!stat.isFile()) throw new Error(`Archive path is not a regular file: ${path}`)
	return gitText(root, ['hash-object', '--no-filters', path])
}

function ownedPaths(manifest: ReturnType<typeof readCandidateManifest>) {
	return manifest
		? [manifestPath, lockPath, ...manifest.packages.map((pkg) => `${archiveDirectory}/${pkg.file}`)]
		: []
}

export function publishCommitArchive(
	root: string,
	candidate: string,
	start: CommitIndex,
	before: ReturnType<typeof readCandidateManifest>,
	after: NonNullable<ReturnType<typeof readCandidateManifest>>,
) {
	const target = new Set(ownedPaths(after))
	const managed = new Set([...ownedPaths(before), ...target])
	const head = spawnSync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
		encoding: 'utf8',
	})
	if (head.error) throw head.error
	let previous = new Map<string, { mode: string; oid: string }>()
	if (head.status === 0) {
		const tree = start.prefix ? `HEAD:${start.prefix}` : 'HEAD'
		const exists = spawnSync('git', ['-C', root, 'cat-file', '-e', tree])
		if (exists.status === 0) previous = treeEntries(root, tree)
	} else if (head.status !== 1) throw new Error(`Cannot read application HEAD: ${head.stderr}`)
	for (const directory of ['.ci', archiveDirectory]) {
		const stat = lstatSync(resolve(root, directory), { throwIfNoEntry: false })
		if (stat && !stat.isDirectory())
			throw new Error(`Archive directory is occupied: ${resolve(root, directory)}`)
	}
	const receiptPath = gitText(root, [
		'rev-parse',
		'--path-format=absolute',
		'--git-path',
		'pluxel-source-index/' + createHash('sha256').update(start.prefix).digest('hex'),
	])
	const receipt: Record<string, string | null> = existsSync(receiptPath)
		? JSON.parse(readFileSync(receiptPath, 'utf8'))
		: {}
	const proposed: Record<string, string | null> = {}
	const changes: string[] = []
	for (const name of managed) {
		const staged = start.entries.get(name)
		const planned = target.has(name)
			? gitText(root, ['hash-object', '-w', '--no-filters', resolve(candidate, name)])
			: undefined
		proposed[name] = planned ?? null
		const current = worktreeOid(root, name)
		if (staged?.mode && staged.mode !== '100644')
			throw new Error(`Unexpected file mode for managed archive: ${name}`)
		if (staged?.oid === planned) continue
		if (
			(previous.get(name)?.oid !== staged?.oid && receipt[name] !== (staged?.oid ?? null)) ||
			(current !== staged?.oid && current !== planned)
		) {
			throw new Error(
				`Archive update conflicts with local changes: ${name}. Review its staged and unstaged diffs.`,
			)
		}
		changes.push(name)
	}
	if (gitText(root, ['write-tree']) !== start.tree)
		throw new Error('Application index changed during export. Review staged changes and retry.')
	if (changes.length === 0) return start.tree

	// Use Git's own index lock and preserve extensions, stage flags, split index, and
	// GIT_INDEX_FILE. No concurrent git add can slip between the comparison and publication.
	const indexPath = gitText(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])
	const lock = indexPath + '.lock'
	closeSync(openSync(lock, 'wx', 0o600))
	let published = false
	try {
		copyFileSync(indexPath, lock)
		const env = { ...process.env, GIT_INDEX_FILE: lock }
		if (gitText(root, ['write-tree'], env) !== start.tree)
			throw new Error('Application index changed before staging the archive. Review and retry.')
		// --index-info reads repository-relative paths even when -C points into a subdirectory.
		const entries = changes.map((name) => {
			const oid = proposed[name]
			const path = start.prefix ? start.prefix + '/' + name : name
			return (oid ? '100644 ' + oid : '0 ' + '0'.repeat(start.tree.length)) + '\t' + path + '\0'
		})
		execFileSync('git', ['-C', root, 'update-index', '-z', '--index-info'], {
			env,
			input: entries.join(''),
		})
		const tree = gitText(root, ['write-tree'], env)
		mkdirSync(resolve(root, archiveDirectory), { recursive: true })
		for (const name of changes) {
			const path = resolve(root, name)
			if (!target.has(name)) {
				rmSync(path, { force: true })
				continue
			}
			const temporary = `${path}.${randomUUID()}.tmp`
			try {
				copyFileSync(resolve(candidate, name), temporary)
				renameSync(temporary, path)
			} finally {
				rmSync(temporary, { force: true })
			}
		}
		// A hook rejection may leave these generated files staged. Remember the exact
		// bytes so a retry can replace them without overwriting independent staged edits.
		mkdirSync(dirname(receiptPath), { recursive: true })
		const receiptTemp = receiptPath + '.' + randomUUID()
		try {
			writeFileSync(receiptTemp, JSON.stringify(proposed))
			renameSync(receiptTemp, receiptPath)
		} finally {
			rmSync(receiptTemp, { force: true })
		}
		renameSync(lock, indexPath)
		published = true
		return tree
	} finally {
		if (!published) rmSync(lock, { force: true })
	}
}

export function commitApplication(
	root: string,
	tree: string,
	message: string,
	log: (...args: unknown[]) => void,
) {
	if (gitText(root, ['write-tree']) !== tree)
		throw new Error('Application index changed before commit. Review staged changes and retry.')
	const diff = spawnSync('git', ['-C', root, 'diff', '--cached', '--quiet', '--exit-code'])
	if (diff.error) throw diff.error
	if (diff.status === 0) {
		log('No changes to commit.')
		return
	}
	if (diff.status !== 1) throw new Error(`Could not compare the staged application: ${diff.stderr}`)
	const result = spawnSync('git', ['-C', root, 'commit', '-m', message], { stdio: 'inherit' })
	if (result.error) throw result.error
	if (result.status !== 0)
		throw new Error('Git commit failed. Inspect the staged changes and retry.')
}
