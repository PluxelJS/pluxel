import { readFile, readdir } from 'node:fs/promises'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { describe, expect, it } from 'vitest'

import { assembleNodeModuleDeploymentArtifacts } from '../src/artifacts/deployment-assembly.ts'

const sourceKey = 'node-1111111111111111'
const builtKey = 'node-2222222222222222'
const sharedKey = 'node-3333333333333333'
const unusedKey = 'node-4444444444444444'

describe('static Node artifact deployment assembly (unit)', () => {
	it('selects referenced artifacts and deduplicates identical packaged keys', async () => {
		await using fixture = await createDiskFixture({
			application: {
				artifacts: { node: { [sourceKey + '.mjs']: 'export const source = true\n' } },
			},
			dependencyA: {
				[builtKey + '.mjs']: 'export const built = true\n',
				[sharedKey + '.mjs']: 'export const shared = true\n',
				[unusedKey + '.mjs']: 'unused stale output A\n',
			},
			dependencyB: {
				[sharedKey + '.mjs']: 'export const shared = true\n',
				[unusedKey + '.mjs']: 'unused stale output B\n',
			},
		})
		const destinationRoot = fixture.getPath('application/artifacts/node')

		await assembleNodeModuleDeploymentArtifacts({
			destinationRoot,
			sourceArtifactKeys: [sourceKey],
			dependencies: [
				{ root: fixture.getPath('dependencyA'), artifactKeys: [builtKey, sharedKey] },
				{ root: fixture.getPath('dependencyB'), artifactKeys: [sharedKey] },
				{ root: fixture.getPath('missing'), artifactKeys: [] },
			],
			requiredArtifactKeys: [sourceKey, builtKey, sharedKey],
		})

		const destinationFiles = await readdir(destinationRoot)
		expect(destinationFiles.sort()).toEqual([
			sourceKey + '.mjs',
			builtKey + '.mjs',
			sharedKey + '.mjs',
		])
		await expect(readFile(destinationRoot + '/' + builtKey + '.mjs', 'utf8')).resolves.toContain(
			'built',
		)
	})

	it.each([true, false])(
		'rejects a selected packaged collision with existing output (source facts: %s)',
		async (hasSourceFacts) => {
			await using fixture = await createDiskFixture({
				application: { [sourceKey + '.mjs']: 'export const owner = "application"\n' },
				dependency: { [sourceKey + '.mjs']: 'export const owner = "dependency"\n' },
			})

			await expect(
				assembleNodeModuleDeploymentArtifacts({
					destinationRoot: fixture.getPath('application'),
					sourceArtifactKeys: hasSourceFacts ? [sourceKey] : [],
					dependencies: [{ root: fixture.getPath('dependency'), artifactKeys: [sourceKey] }],
					requiredArtifactKeys: [sourceKey],
				}),
			).rejects.toThrow('Node artifact content collision for ' + sourceKey)
		},
	)

	it('rejects conflicting bytes from two selected packaged owners', async () => {
		await using fixture = await createDiskFixture({
			application: {},
			dependencyA: { [builtKey + '.mjs']: 'export const version = 1\n' },
			dependencyB: { [builtKey + '.mjs']: 'export const version = 2\n' },
		})

		await expect(
			assembleNodeModuleDeploymentArtifacts({
				destinationRoot: fixture.getPath('application'),
				sourceArtifactKeys: [],
				dependencies: [
					{ root: fixture.getPath('dependencyA'), artifactKeys: [builtKey] },
					{ root: fixture.getPath('dependencyB'), artifactKeys: [builtKey] },
				],
				requiredArtifactKeys: [builtKey],
			}),
		).rejects.toThrow('Node artifact content collision for ' + builtKey)
	})

	it('requires source facts even when a matching destination file exists', async () => {
		await using fixture = await createDiskFixture({
			application: { [sourceKey + '.mjs']: 'export const source = true\n' },
		})

		await expect(
			assembleNodeModuleDeploymentArtifacts({
				destinationRoot: fixture.getPath('application'),
				sourceArtifactKeys: [],
				dependencies: [],
				requiredArtifactKeys: [sourceKey],
			}),
		).rejects.toThrow('Required Node artifact was not found')
	})

	it('does not replace missing current source output with a packaged copy', async () => {
		await using fixture = await createDiskFixture({
			application: {},
			dependency: { [sourceKey + '.mjs']: 'export const stale = true\n' },
		})

		await expect(
			assembleNodeModuleDeploymentArtifacts({
				destinationRoot: fixture.getPath('application'),
				sourceArtifactKeys: [sourceKey],
				dependencies: [{ root: fixture.getPath('dependency'), artifactKeys: [sourceKey] }],
				requiredArtifactKeys: [sourceKey],
			}),
		).rejects.toThrow('Required Node artifact was not found in ' + fixture.getPath('application'))
	})

	it('does not substitute local source output for a missing selected packaged artifact', async () => {
		await using fixture = await createDiskFixture({
			application: { [sourceKey + '.mjs']: 'export const source = true\n' },
		})

		await expect(
			assembleNodeModuleDeploymentArtifacts({
				destinationRoot: fixture.getPath('application'),
				sourceArtifactKeys: [sourceKey],
				dependencies: [{ root: fixture.getPath('missing'), artifactKeys: [sourceKey] }],
				requiredArtifactKeys: [sourceKey],
			}),
		).rejects.toThrow('Required Node artifact was not found in ' + fixture.getPath('missing'))
	})
})
