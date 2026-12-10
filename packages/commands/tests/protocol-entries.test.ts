import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'

vi.mock('capnweb', () => {
	throw new Error('Cap’n Web is not installed')
})

it('loads the standalone kernel and argv without a protocol runtime', async () => {
	const { defineCommand, Result } = await import('../src/index')
	const { createArgvRouter } = await import('../src/argv')
	const { Type } = await import('../src/typebox')
	const command = defineCommand({
		name: 'echo',
		description: 'Echo',
		input: Type.Object({ text: Type.String() }),
		execute: ({ text }) => Result.ok(text),
	})
	const router = createArgvRouter()
	using _binding = router.bind(command)
	const call = router.resolve('echo --text hello')
	expect(await call?.command.execute(call.candidate)).toMatchObject({ value: 'hello' })
})

it('loads published entries and shares ForbiddenError with the Core peer', () => {
	const entries = ['', '/argv', '/typebox', '/capnweb', '/mcp', '/manifest', '/pluxel']
	const source = [
		"import assert from 'node:assert/strict'",
		"import { createRequire } from 'node:module'",
		'const require = createRequire(import.meta.url)',
		'for (const entry of ' + JSON.stringify(entries) + ') {',
		"  await import('@pluxel/commands' + entry)",
		"  require('@pluxel/commands' + entry)",
		'}',
		"const core = await import('@pluxel/core/better-result')",
		"const commands = await import('@pluxel/commands')",
		"const hostCommands = await import('@pluxel/commands/pluxel')",
		'assert.equal(commands.ForbiddenError, core.ForbiddenError)',
		'assert.equal(hostCommands.ForbiddenError, core.ForbiddenError)',
		"assert.equal(require('@pluxel/commands').ForbiddenError, require('@pluxel/core/better-result').ForbiddenError)",
	].join('\n')
	expect(() =>
		execFileSync(process.execPath, ['--input-type=module', '--eval', source], {
			cwd: new URL('..', import.meta.url),
			stdio: 'pipe',
		}),
	).not.toThrow()
	const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
	expect(manifest.peerDependencies).toEqual({
		'@pluxel/core': 'workspace:^',
		capnweb: 'catalog:prod',
	})
	expect(manifest.peerDependenciesMeta).toEqual({
		capnweb: { optional: true },
	})
})

it('installs Commands in pure Core and resolves its verified control material', () => {
	const source = [
		"import assert from 'node:assert/strict'",
		"import { readFileSync } from 'node:fs'",
		"import { createCoreContextHost } from '@pluxel/core/host'",
		"import { verifyPluginControlMaterial } from '@pluxel/core/internal/control-manifest'",
		"import { Commands, commands } from '@pluxel/commands/pluxel'",
		"import { Commands as ControlCommands } from '@pluxel/commands/control'",
		"const control = new URL('.', import.meta.resolve('@pluxel/commands/control'))",
		"const manifestText = readFileSync(new URL('manifest.json', control), 'utf8')",
		'const manifest = JSON.parse(manifestText)',
		"const files = Object.fromEntries(manifest.files.map(({ path }) => [path, readFileSync(new URL(path, control), 'utf8')]))",
		"await verifyPluginControlMaterial(manifest, { ...files, 'manifest.json': manifestText })",
		'const { provides, lifecycle } = commands()',
		'const root = createCoreContextHost({ services: provides, createLifecycleHooks: lifecycle }).createRoot()',
		'assert.equal(root.service(ControlCommands), root.service(Commands))',
		'assert.deepEqual(root.service(Commands).snapshot(), { revision: 0, descriptors: [] })',
	].join('\n')
	expect(() =>
		execFileSync(process.execPath, ['--input-type=module', '--eval', source], {
			cwd: new URL('..', import.meta.url),
			stdio: 'pipe',
		}),
	).not.toThrow()
})
