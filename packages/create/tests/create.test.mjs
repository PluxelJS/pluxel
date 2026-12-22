import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { loadConfigFromFile } from 'vite-plus'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { repositoryPackages, isPublishablePackage } from '../../../scripts/repository-packages.mjs'
import { resolveDevSelection } from '@pluxel/agent-sdk/internal/client'

const packageRoot = resolve(import.meta.dirname, '..')
const packageManifest = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8'))
const bin = resolve(packageRoot, packageManifest.bin['create-pluxel'])
const execute = promisify(execFile)
let temporaryRoot

beforeAll(async () => {
	temporaryRoot = await mkdtemp(join(tmpdir(), 'create-pluxel-test-'))
})

afterAll(async () => {
	await rm(temporaryRoot, { recursive: true, force: true })
})

describe('create-pluxel', () => {
	it('generates a governed starter in an existing empty directory', async () => {
		const generated = resolve(temporaryRoot, 'starter')
		await mkdir(generated)
		const result = await run(bin, ['starter', '--no-install'], temporaryRoot)
		assert.equal(result.code, 0, result.stderr)

		await prepareGovernance(generated)
		const governance = await run(
			process.execPath,
			['scripts/check-workspace-governance.mjs'],
			generated,
		)
		assert.equal(governance.code, 0, governance.stderr)
		assert.match(await readFile(resolve(generated, '.gitignore'), 'utf8'), /node_modules\//)
		const generatedManifest = JSON.parse(await readFile(resolve(generated, 'package.json'), 'utf8'))
		const repositoryManifest = JSON.parse(
			await readFile(resolve(packageRoot, '../../package.json'), 'utf8'),
		)
		assert.equal(generatedManifest.packageManager, repositoryManifest.packageManager)
		const { project: devProfile } = await resolveDevSelection({ root: generated })
		assert.deepEqual(devProfile, {
			workspace: generated,
			root: resolve(generated, 'host/web'),
		})
		assert.equal(generatedManifest.scripts.dev, 'pitchfork start app')
		assert.equal(generatedManifest.scripts['dev:local'], 'vp run @example/host#dev:server')
		assert.equal(generatedManifest.scripts['hooks:install'], 'vp hooks enable')
		assert.deepEqual(await readdir(resolve(generated, '.vite-hooks')), ['pre-commit'])
		const preCommit = await readFile(resolve(generated, '.vite-hooks/pre-commit'), 'utf8')
		assert.equal(preCommit.trim(), 'vp staged')
		assert.match(result.stdout, /vp run hooks:install/)
		const ci = await readFile(resolve(generated, '.github/workflows/ci.yml'), 'utf8')
		assert.match(ci, /run: vp run .*workspace:verify/)
		assert.doesNotMatch(ci, /\bhk\b/)
		assert.doesNotMatch(await readFile(resolve(generated, 'mise.toml'), 'utf8'), /^hk\s*=/m)
		const files = await readdir(generated)
		assert.equal(files.includes('hk.pkl'), false)
		assert.match(
			await readFile(resolve(generated, 'pitchfork.toml'), 'utf8'),
			/vp run @example\/host#dev:server/,
		)
		assert.match(result.stdout, /vp install/)
		assert.match(result.stdout, /vp run test/)
		assert.match(result.stdout, /vp run @example\/todo-plugin#check-tests tests\/plugin\.test\.ts/)

		const generatedWorkspace = await readFile(resolve(generated, 'pnpm-workspace.yaml'), 'utf8')
		const catalog = /^  pluxel:\n(?: {4}[^\n]*\n)+/m
		const generatedCatalog = generatedWorkspace.match(catalog)?.[0]
		assert.ok(generatedCatalog)
		const versions = new Map(
			repositoryPackages
				.filter(isPublishablePackage)
				.map(({ manifest }) => [manifest.name, manifest.version]),
		)
		const ranges = [...generatedCatalog.matchAll(/^    '(@pluxel\/[^']+)': (.+)$/gm)]
		assert.ok(ranges.length > 0)
		for (const [, name, range] of ranges) {
			assert.ok(versions.has(name), `Unknown first-party catalog package: ${name}`)
			assert.equal(range, `^${versions.get(name)}`, name)
		}
	})

	it('checks declaration identity and package ownership in the generated workspace', async () => {
		const generated = resolve(temporaryRoot, 'declarations')
		const result = await run(bin, ['declarations', '--no-install'], temporaryRoot)
		assert.equal(result.code, 0, result.stderr)
		await prepareGovernance(generated)
		const src = resolve(generated, 'packages/domain/src')
		for (const [name, source] of Object.entries({
			'empty.ts': "import { Plugin } from '@pluxel/core'; @Plugin() class P {}",
			'alias.ts': "import { Plugin as Mark } from '@pluxel/core'; @Mark() class P {}",
			'namespace.ts': "import * as c from '@pluxel/core'; @c.Plugin() class P {}",
			'missing.ts': "import { BasePlugin as Base } from '@pluxel/core'; class P extends Base {}",
			'foreign.ts': "import { Plugin } from './decorators'; @Plugin({}) class P {}",
			'text.ts': "export const sample = '@Plugin() class P {}'",
			'abstract.ts':
				"import { BasePlugin } from '@pluxel/core'; abstract class P extends BasePlugin {}",
			'fake.test.ts': "import { Plugin } from '@pluxel/core'; @Plugin() class P {}",
		}))
			await writeFile(join(src, name), source)
		const fake = resolve(src, 'example')
		await mkdir(fake)
		await writeFile(join(fake, 'package.json'), '{}')
		await writeFile(
			join(fake, 'nested.ts'),
			"import { Plugin } from '@pluxel/core'; @Plugin() class P {}",
		)
		const governance = await run(
			process.execPath,
			['scripts/check-workspace-governance.mjs'],
			generated,
		)
		assert.notEqual(governance.code, 0)
		for (const name of ['empty.ts', 'alias.ts', 'namespace.ts', 'missing.ts'])
			assert.ok(
				governance.stderr.includes(`packages/domain/src/${name} declares a concrete @Plugin`),
				governance.stderr,
			)
		assert.doesNotMatch(
			governance.stderr,
			/foreign\.ts|text\.ts|abstract\.ts|fake\.test|nested\.ts/,
		)
	})

	it('does not overwrite a non-empty destination', async () => {
		const destination = resolve(temporaryRoot, 'occupied')
		await mkdir(destination)
		const marker = resolve(destination, 'README.md')
		await writeFile(marker, 'Existing project\n')
		const result = await run(bin, ['occupied', '--no-install'], temporaryRoot)
		assert.notEqual(result.code, 0)
		assert.match(result.stderr, /Destination is not empty/)
		assert.equal(await readFile(marker, 'utf8'), 'Existing project\n')
	})

	it('discovers new test scripts from declared members and preserves custom scripts', async () => {
		const generated = resolve(temporaryRoot, 'tests')
		const result = await run(bin, ['tests', '--no-install'], temporaryRoot)
		assert.equal(result.code, 0, result.stderr)
		await prepareGovernance(generated)
		for (const [name, scripts] of Object.entries({
			standard: { test: 'vp run check-tests' },
			custom: { test: 'node --test' },
			lifecycle: { pretest: 'node prepare.mjs', test: 'vp run check-tests' },
			excluded: { test: 'node --test' },
			untested: {},
		})) {
			const dir = join(generated, 'packages', name)
			await mkdir(dir)
			await writeFile(join(dir, 'package.json'), JSON.stringify({ name, scripts }))
		}
		const file = join(generated, 'pnpm-workspace.yaml')
		const yaml = await readFile(file, 'utf8')
		await writeFile(
			file,
			yaml.replace('packages:\n', "packages:\n  - '.'\n  - '!packages/excluded'\n"),
		)
		const loaded = await loadConfigFromFile(
			{ command: 'build', mode: 'test' },
			join(generated, 'vite.config.ts'),
			generated,
		)
		assert.ok(
			Object.values(loaded.config.staged).includes('vp check --no-error-on-unmatched-pattern'),
		)
		const tasks = loaded.config.run.tasks['workspace:test'].dependsOn
		assert.deepEqual([...tasks].sort(), [
			'@example/audit-plugin#check-tests',
			'@example/domain#check-tests',
			'@example/http-plugin#check-tests',
			'@example/todo-plugin#check-tests',
			'custom#test',
			'lifecycle#test',
			'standard#check-tests',
		])
	})

	it('checks exact workspace membership and external dependency catalogs', async () => {
		const result = await run(bin, ['unmanaged-catalog', '--no-install'], temporaryRoot)
		assert.equal(result.code, 0, result.stderr)

		const generated = resolve(temporaryRoot, 'unmanaged-catalog')
		const file = join(generated, 'pnpm-workspace.yaml')
		const yaml = await readFile(file, 'utf8')
		await writeFile(file, yaml.replace('  - host\n', ''))
		const manifestPath = resolve(generated, 'packages/domain/package.json')
		const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
		manifest.dependencies = { nanoid: '^5.1.6' }
		await writeFile(manifestPath, `${JSON.stringify(manifest, undefined, '\t')}\n`)

		await prepareGovernance(generated)
		const governance = await run(
			process.execPath,
			['scripts/check-workspace-governance.mjs'],
			generated,
		)
		assert.notEqual(governance.code, 0)
		assert.match(governance.stderr, /workspace is missing host\b/)
		assert.doesNotMatch(governance.stderr, /workspace is missing host\/web/)
		assert.match(
			governance.stderr,
			/packages\/domain\/package\.json: dependencies\.nanoid must be governed by a catalog/,
		)
	})
})

// Exercise the shipped governance script with the same direct dependencies as an installed starter.
async function prepareGovernance(root) {
	const require = createRequire(import.meta.url)
	await mkdir(resolve(root, 'node_modules/@pluxel'), { recursive: true })
	for (const [name, target] of [
		['@pluxel/rolldown', resolve(packageRoot, '../rolldown')],
		['vite-plus', dirname(require.resolve('vite-plus/package.json'))],
	])
		await symlink(target, resolve(root, 'node_modules', name), 'dir')
}

async function run(command, args, cwd) {
	try {
		return { ...(await execute(command, args, { cwd, timeout: 4000 })), code: 0 }
	} catch (error) {
		if (typeof error.code !== 'number') throw error
		return error
	}
}
