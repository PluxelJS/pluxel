import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { packTar } from 'modern-tar'
import { expect, it } from 'vitest'
import { archiveDoctor, archivePnpmfileContents, writeArchiveLock } from '../src/source/archive'

const run = promisify(execFile)
it('locks a staged Git dependency as an archive and detects changes even after a warm install', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-archive-'))
	const dir = join(root, '.ci/pluxel'),
		upstream = join(root, 'provider')
	try {
		await mkdir(dir, { recursive: true })
		await mkdir(upstream)
		await writeFile(
			join(upstream, 'package.json'),
			JSON.stringify({
				name: '@pluxel/cli',
				version: '1.0.0',
				bin: { pluxel: 'index.js' },
				peerDependencies: { sibling: '*' },
			}),
		)
		await writeFile(join(upstream, 'index.js'), "module.exports='A'\n")
		const entries = await Promise.all(
			['package.json', 'index.js'].map(async (file) => {
				const body = await readFile(join(upstream, file))
				return { header: { name: 'package/' + file, size: body.length }, body }
			}),
		)
		await writeFile(join(dir, 'provider-a.tgz'), gzipSync(await packTar(entries)))
		for (const name of ['sibling', 'sibling-v2', 'other']) {
			await mkdir(join(root, 'vendor', name), { recursive: true })
			await writeFile(
				join(root, 'vendor', name, 'package.json'),
				JSON.stringify(
					name === 'sibling-v2'
						? { name: 'sibling', version: '2.0.0' }
						: { name, version: '1.0.0' },
				),
			)
		}
		const member = join(root, 'members/plugin')
		await mkdir(join(member, 'src'), { recursive: true })
		await writeFile(
			join(member, 'package.json'),
			JSON.stringify({
				name: 'plugin',
				dependencies: { '@pluxel/cli': '1.0.0', sibling: 'file:../../vendor/sibling-v2' },
			}),
		)
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({
				name: 'consumer',
				packageManager: 'pnpm@11.28.10',
				dependencies: { '@pluxel/cli': '1.0.0', sibling: 'file:vendor/sibling', other: '1.0.0' },
			}),
		)
		await writeFile(
			join(root, 'pnpm-workspace.yaml'),
			'packages: [members/*]\noverrides:\n  other: file:vendor/other\n',
		)
		await writeFile(join(root, '.pnpmfile.cjs'), archivePnpmfileContents())
		await mkdir(join(root, '.pluxel'))
		await writeFile(
			join(root, '.pluxel/source-pnpmfile.cjs'),
			"exports.hooks={updateConfig(c){return {...c,overrides:{...c.overrides,'@pluxel/cli':'link:provider'}}}}",
		)
		await run('vp', ['install', '--offline', '--lockfile-only'], {
			cwd: root,
			env: { ...process.env, PLUXEL_SOURCE_MODE: 'git', PNPM_CONFIG_WORKSPACE_DIR: root },
		})
		await rm(join(root, '.pluxel'), { recursive: true })
		const bytes = await readFile(join(dir, 'provider-a.tgz'))
		const pkg = {
			name: '@pluxel/cli',
			version: '1.0.0',
			repository: 'test',
			commit: 'test',
			path: '.',
			fingerprint: 'abc',
			file: 'provider-a.tgz',
			sha256: createHash('sha256').update(bytes).digest('hex'),
		}
		const m = await writeArchiveLock(root, [pkg])
		const relaxed = await writeArchiveLock(root, [{ ...pkg, commit: 'other' }])
		expect(relaxed.lockSha256).toBe(m.lockSha256)
		const env = { ...process.env, PLUXEL_SOURCE_MODE: 'archive', PNPM_CONFIG_WORKSPACE_DIR: root }
		const install = () =>
			run('vp', ['install', '--offline', '--frozen-lockfile'], { cwd: root, env })
		await install()
		const { assertArchiveCli } = createRequire(import.meta.url)(join(root, '.pnpmfile.cjs'))
		const rootBin = await realpath(join(root, 'node_modules/@pluxel/cli/index.js'))
		const memberBin = await realpath(join(member, 'node_modules/@pluxel/cli/index.js'))
		expect(memberBin).not.toBe(rootBin)
		assertArchiveCli(root, rootBin)
		assertArchiveCli(root, memberBin, join(member, 'src'))
		expect(() => assertArchiveCli(root, rootBin, member)).toThrow(/Archive CLI mismatch/)
		const lines: string[] = []
		await archiveDoctor(root, (s) => lines.push(s))
		expect(lines.join(' ')).toContain('@pluxel/cli@1.0.0')
		await mkdir(join(root, 'members/new'), { recursive: true })
		await writeFile(join(root, 'members/new/package.json'), '{"name":"new"}')
		await expect(install()).rejects.toThrow(/archive mismatch.*members\/new\/package.json/s)
		await rm(join(root, 'members/new'), { recursive: true })
		await rm(join(root, 'node_modules/@pluxel/cli'))
		await symlink(upstream, join(root, 'node_modules/@pluxel/cli'))
		await expect(archiveDoctor(root, () => {})).rejects.toThrow(/Archive source mismatch/)
		await writeFile(join(dir, pkg.file), 'corrupt')
		await expect(install()).rejects.toThrow(/archive mismatch.*provider-a.tgz/s)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 60_000)
