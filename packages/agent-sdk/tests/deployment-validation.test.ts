import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readDeploymentConfigSchema, validateDeploymentFile } from '@pluxel/agent-sdk'

it('checks in-memory YAML in a directory with no installed application', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-validation-'))
	try {
		const file = 'unsaved.yaml'
		const text = "version: 1\npluginNodes:\n  'package:example::Plugin':\n    config: {count: 7}\n"
		expect(await validateDeploymentFile({ root, file, text })).toMatchObject({
			file: join(root, file),
			status: 'unverified',
			document: { status: 'valid' },
			nodes: [{ node: 'package:example::Plugin', status: 'unverified' }],
		})
		const node = {
			definition: { entry: { kind: 'package-root', packageName: 'example' }, exportName: 'Plugin' },
			variant: 'fork',
			forkId: 'blue',
		} as const
		const selected = await validateDeploymentFile({ root, file, text, node })
		expect(selected.nodes).toMatchObject([{ node: 'package:example::Plugin#fork=blue' }])
		await expect(validateDeploymentFile({ root, file })).rejects.toMatchObject({ code: 'ENOENT' })
		await writeFile(join(root, file), Buffer.from([0x76, 0x3a, 0x20, 0xff]))
		expect(await validateDeploymentFile({ root, file })).toMatchObject({
			status: 'invalid',
			document: {
				status: 'invalid',
				issue: { stage: 'yaml', message: 'Expected a UTF-8 document' },
			},
		})
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

it('selects the project Host and reports missing draft support before using a disk validator', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-target-host-'))
	try {
		const owner = join(root, 'node_modules/@pluxel/host')
		await mkdir(owner, { recursive: true })
		await writeFile(
			join(owner, 'package.json'),
			JSON.stringify({
				name: '@pluxel/host',
				version: createRequire(import.meta.url)('@pluxel/host/package.json').version,
				type: 'module',
				exports: {
					'./package.json': './package.json',
					'./internal/validate-deployment': './validation.mjs',
				},
			}),
		)
		await writeFile(
			join(owner, 'validation.mjs'),
			[
				"export function validateDeploymentFile() { throw new Error('disk validator received a draft') }",
				'export const readDeploymentConfigSchema = ({ node }) => ({ title: node })',
			].join('\n'),
		)
		const application = 'dist/app.mjs'
		const node = {
			definition: { entry: { kind: 'package-root', packageName: 'example' }, exportName: 'Plugin' },
			variant: 'default',
		} as const
		expect(await readDeploymentConfigSchema({ root, application, node })).toEqual({
			title: 'package:example::Plugin',
		})
		await expect(
			validateDeploymentFile({ root, application, file: 'draft.yaml', text: 'version: 1\n' }),
		).rejects.toMatchObject({ code: 'pluxel_capability_owner_incompatible' })
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})
