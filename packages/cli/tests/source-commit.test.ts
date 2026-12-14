import { execFileSync } from 'node:child_process'
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { archivePnpmfileContents } from '../src/source/archive'
import { commitSourceWorkspace } from '../src/source/commit'
import {
	materializeCommitIndex,
	publishCommitArchive,
	readCandidateManifest,
	readCommitIndex,
} from '../src/source/commit-index'
import { exportSourcePackage } from '../src/source/commit-packages'

vi.mock('../src/source/registry', async (original) => ({
	...(await original<typeof import('../src/source/registry')>()),
	discoverCliCheckout: () => ({}),
}))

const temporary: string[] = []
afterEach(() => {
	for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true })
})
function directory() {
	const root = mkdtempSync(join(tmpdir(), 'source-commit-test-'))
	temporary.push(root)
	return root
}
function write(root: string, path: string, data: string) {
	mkdirSync(dirname(join(root, path)), { recursive: true })
	writeFileSync(join(root, path), data)
}
function git(root: string, ...args: string[]) {
	return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trimEnd()
}
function repository() {
	const root = directory()
	git(root, 'init', '-q')
	configureRepository(root)
	return root
}
function configureRepository(root: string) {
	git(root, 'config', 'user.name', 'Fixture')
	git(root, 'config', 'user.email', 'fixture@example.test')
	git(root, 'config', 'commit.gpgSign', 'false')
	git(root, 'config', 'core.hooksPath', '.git/hooks')
}

it('reads staged installation blobs in a nested app and materializes a local directory on demand', () => {
	const repo = repository()
	const root = join(repo, 'apps/app'),
		candidate = directory()
	write(root, 'package.json', '{"name":"app"}')
	write(root, 'business.ts', 'business')
	write(root, 'patches/change.patch', 'staged patch')
	git(repo, 'add', '.')
	write(root, 'package.json', '{"name":"unstaged"}')
	write(root, 'patches/change.patch', 'unstaged patch')
	const materialize = materializeCommitIndex(root, readCommitIndex(root), candidate)
	expect(readFileSync(join(candidate, 'package.json'), 'utf8')).toBe('{"name":"app"}')
	expect(existsSync(join(candidate, 'business.ts'))).toBe(false)
	expect(existsSync(join(candidate, 'patches/change.patch'))).toBe(false)
	materialize('patches')
	expect(readFileSync(join(candidate, 'patches/change.patch'), 'utf8')).toBe('staged patch')
})

it('exports a private source, preserves partial staging, protects edits, and retries after a rejected hook', async () => {
	const provider = repository(),
		app = repository()
	const url = 'https://example.test/source/provider'
	const logs: unknown[][] = []
	const commit = (all = false) =>
		commitSourceWorkspace({
			root: app,
			registryPath: join(app, 'missing-registry.json'),
			message: 'update',
			all,
			log: (...parts) => logs.push(parts),
		})
	git(provider, 'remote', 'add', 'origin', url)
	write(
		provider,
		'package.json',
		JSON.stringify({
			name: 'test-provider',
			private: true,
			version: '0.0.0',
			main: 'index.js',
			packageManager: 'pnpm@11.28.10',
			files: ['index.js'],
		}),
	)
	write(provider, 'index.js', 'exports.value = "A"')
	git(provider, 'add', '.')
	git(provider, 'commit', '-qm', 'initial')
	write(app, '.gitignore', '.pluxel\nnode_modules\n')
	write(
		app,
		'package.json',
		JSON.stringify({
			name: 'consumer',
			packageManager: 'pnpm@11.28.10',
			dependencies: { 'test-provider': '0.0.0' },
		}),
	)
	write(app, 'pluxel.sources.jsonc', JSON.stringify({ version: 1, sources: [url] }))
	write(
		app,
		'.pluxel/development.json',
		JSON.stringify({
			version: 1,
			source: { kind: 'git', root: provider, version: '0' },
			complete: true,
			checkouts: { [url]: provider },
		}),
	)
	write(app, '.pnpmfile.cjs', archivePnpmfileContents())
	write(
		app,
		'pnpm-lock.yaml',
		"lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      test-provider:\n        specifier: link:provider\n        version: link:provider\n",
	)
	write(app, 'business.txt', 'staged business')
	git(app, 'add', '.')
	write(app, 'business.txt', 'unstaged business')
	write(app, 'package.json', '{"name":"unstaged-app"}')
	// Generated tarballs are staged as the verified raw bytes, including in repos with filters.
	write(app, '.git/info/attributes', '*.tgz filter=archive-test\n')
	git(app, 'config', 'filter.archive-test.clean', 'printf filtered')
	await commit()
	rmSync(join(app, '.git/info/attributes'))
	const first = git(app, 'rev-parse', 'HEAD')
	expect(git(app, 'show', 'HEAD:business.txt')).toBe('staged business')
	expect(git(app, 'diff', '--name-only')).toBe('business.txt\npackage.json')
	const original = readCandidateManifest(app)!
	expect(git(app, 'rev-parse', 'HEAD:.ci/pluxel/' + original.packages[0].file)).toBe(
		git(app, 'hash-object', '--no-filters', join(app, '.ci/pluxel', original.packages[0].file)),
	)
	expect(original.packages[0]).toMatchObject({
		name: 'test-provider',
		version: '0.0.0',
		dirty: false,
	})
	await commit()
	expect(git(app, 'rev-parse', 'HEAD')).toBe(first)
	expect(logs.some(([line]) => line === 'No changes to commit.')).toBe(true)
	git(app, 'restore', 'package.json')
	write(provider, 'index.js', 'exports.value = "B"')
	write(app, '.git/hooks/pre-commit', '#!/bin/sh\nexit 1\n')
	chmodSync(join(app, '.git/hooks/pre-commit'), 0o755)
	await expect(commit(true)).rejects.toThrow('Git commit failed')
	expect(git(app, 'rev-parse', 'HEAD')).toBe(first)
	const second = readCandidateManifest(app)!
	expect(second.packages[0].sha256).not.toBe(original.packages[0].sha256)
	expect(second.packages[0].dirty).toBe(true)
	// A later retry can regenerate its own staged files while respecting independent edits.
	write(provider, 'index.js', 'exports.value = "C"')
	const file = '.ci/pluxel/' + second.packages[0].file
	write(app, file, 'unstaged human edit')
	await expect(commit()).rejects.toThrow('conflicts with local changes')
	expect(readFileSync(join(app, file), 'utf8')).toBe('unstaged human edit')
	git(app, 'restore', file)
	rmSync(join(app, '.git/hooks/pre-commit'))
	await commit()
	expect(git(app, 'show', 'HEAD:business.txt')).toBe('unstaged business')
	expect(git(app, 'status', '--short')).toBe('')
	expect(readCandidateManifest(app)!.packages[0].sha256).not.toBe(second.packages[0].sha256)
	const pin = readCommitIndex(app),
		candidate = directory()
	materializeCommitIndex(app, pin, candidate)
	write(app, 'other.txt', 'changed mid-export')
	git(app, 'add', 'other.txt')
	const manifest = readCandidateManifest(candidate)!
	expect(() => publishCommitArchive(app, candidate, pin, manifest, manifest)).toThrow(
		'index changed',
	)
	const binding = JSON.parse(readFileSync(join(app, '.pluxel/development.json'), 'utf8'))
	write(app, '.pluxel/development.json', JSON.stringify({ ...binding, complete: false }))
	await expect(commit()).rejects.toThrow('binding is incomplete')
}, 120_000)

it('materializes and index-checks workspace packages and patches inside a staged Git submodule', () => {
	const upstreamSub = repository(),
		app = repository(),
		candidate = directory()
	write(upstreamSub, 'packages/a/package.json', '{"name":"@sub/a","version":"1.0.0"}')
	write(upstreamSub, 'patches/dep.patch', 'staged submodule patch')
	git(upstreamSub, 'add', '.')
	git(upstreamSub, 'commit', '-qm', 'initial submodule')
	execFileSync(
		'git',
		[
			'-C',
			app,
			'-c',
			'protocol.file.allow=always',
			'submodule',
			'add',
			'-q',
			upstreamSub,
			'vendor/lib',
		],
		{ encoding: 'utf8' },
	)
	const subCheckout = join(app, 'vendor/lib')
	configureRepository(subCheckout)
	write(app, 'package.json', '{"name":"consumer"}')
	write(app, 'pnpm-workspace.yaml', 'packages:\n  - vendor/lib/packages/*\n')
	write(app, '.pnpmfile.cjs', archivePnpmfileContents())
	write(app, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies: {}\n")
	git(app, 'add', '.')
	// Mutate the submodule worktree without staging a new gitlink.
	write(subCheckout, 'packages/a/package.json', '{"name":"@sub/a","version":"9.9.9"}')
	write(subCheckout, 'patches/dep.patch', 'unstaged submodule patch')
	const materialize = materializeCommitIndex(app, readCommitIndex(app), candidate)
	expect(readFileSync(join(candidate, 'vendor/lib/packages/a/package.json'), 'utf8')).toBe(
		'{"name":"@sub/a","version":"1.0.0"}',
	)
	materialize('vendor/lib/patches/dep.patch')
	expect(readFileSync(join(candidate, 'vendor/lib/patches/dep.patch'), 'utf8')).toBe(
		'staged submodule patch',
	)
	// Verify --check-index works with hook-exported GIT_DIR and catches submodule gitlink drift.
	const sha = (data: string) =>
		execFileSync(
			process.execPath,
			[
				'-e',
				'const c=require("node:crypto");process.stdout.write(c.createHash("sha256").update(process.argv[1]).digest("hex"))',
				data,
			],
			{ encoding: 'utf8' },
		)
	const lockBody = "lockfileVersion: '9.0'\nimporters:\n  ../..:\n    dependencies: {}\n"
	write(app, '.ci/pluxel/pnpm-lock.yaml', lockBody)
	write(
		app,
		'.ci/pluxel/manifest.json',
		JSON.stringify({
			version: 1,
			packages: [],
			members: ['.', 'vendor/lib/packages/a'],
			patterns: ['vendor/lib/packages/*'],
			directories: [],
			singletons: {},
			lockSha256: sha(lockBody),
			inputs: {
				'.pnpmfile.cjs': sha(archivePnpmfileContents()),
				'package.json': sha('{"name":"consumer"}'),
				'pnpm-lock.yaml': sha("lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies: {}\n"),
				'pnpm-workspace.yaml': sha('packages:\n  - vendor/lib/packages/*\n'),
				'vendor/lib/packages/a/package.json': sha('{"name":"@sub/a","version":"1.0.0"}'),
				'vendor/lib/patches/dep.patch': sha('staged submodule patch'),
			},
		}),
	)
	git(app, 'add', '.ci/pluxel')
	const hookEnv = {
		...process.env,
		GIT_DIR: join(app, '.git'),
		GIT_INDEX_FILE: join(app, '.git/index'),
	}
	expect(() =>
		execFileSync(process.execPath, [join(app, '.pnpmfile.cjs'), '--check-index'], {
			cwd: app,
			env: hookEnv,
		}),
	).not.toThrow()
	// Advance and stage the submodule gitlink; index check must detect the stale archive.
	git(subCheckout, 'add', '.')
	git(subCheckout, 'commit', '-qm', 'update submodule')
	git(app, 'add', 'vendor/lib')
	expect(() =>
		execFileSync(process.execPath, [join(app, '.pnpmfile.cjs'), '--check-index'], {
			cwd: app,
			env: hookEnv,
			stdio: 'pipe',
		}),
	).toThrow(/Pluxel archive mismatch/)
})

it('explains why unversioned private packages cannot be archived for CI', () => {
	expect(() =>
		exportSourcePackage(
			{
				name: '@acme/internal',
				dir: '/repo/packages/internal',
				manifestPath: '/repo/packages/internal/package.json',
				manifest: { name: '@acme/internal', private: true },
			},
			{} as never,
			new Map(),
			'/tmp/archive',
			undefined,
			() => {},
		),
	).toThrow(
		'Cannot archive @acme/internal: /repo/packages/internal/package.json has no version (private workspace package). CI source archives require publishable versioned packages; keep unversioned packages on local Git source linking instead of fabricating a version.',
	)
	expect(() =>
		exportSourcePackage(
			{
				name: '@acme/unversioned',
				dir: '/repo/packages/unversioned',
				manifestPath: '/repo/packages/unversioned/package.json',
				manifest: { name: '@acme/unversioned' },
			},
			{} as never,
			new Map(),
			'/tmp/archive',
			undefined,
			() => {},
		),
	).toThrow(
		'Cannot archive @acme/unversioned: /repo/packages/unversioned/package.json has no version. CI source archives require publishable versioned packages; keep unversioned packages on local Git source linking instead of fabricating a version.',
	)
})
