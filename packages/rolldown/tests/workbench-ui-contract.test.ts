import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { parsePluginDefinitionAddress } from '@pluxel/core'
import { createWorkbenchFederationProducerPlan } from '@pluxel/core/federation'
import { createFixture } from 'fs-fixture'
import { join } from 'pathe'
import { describe, expect, it } from 'vitest'
import { resolveWorkbenchFederationShared } from '../src/workbench/build-contract'
import { buildWorkbenchFederationProducer } from '../src/workbench/ui'

const reactExportNames = Object.keys(createRequire(import.meta.url)('react')).filter(
	(name) => name !== 'default',
)

const definition = parsePluginDefinitionAddress({
	entry: { kind: 'package-root', packageName: '@example/workbench-producer' },
	exportName: 'WorkbenchProducerPlugin',
})

function createPlan(buildRevision = 'revision-a') {
	return createWorkbenchFederationProducerPlan({
		definition,
		buildRevision,
		entries: [
			{
				descriptor: { kind: 'attachment', owner: definition, key: 'picker' },
				bridgeEntryPath: 'src/ui/picker.ts',
			},
			{
				descriptor: { kind: 'view', owner: definition, key: 'manager' },
				bridgeEntryPath: 'src/ui/manager.ts',
			},
		],
	})
}

function packageFiles(name: string, version: string, exports: readonly string[]) {
	const packageExports = Object.fromEntries(
		exports.map((subpath) => [subpath, subpath === '.' ? './index.js' : `${subpath}.js`]),
	)
	return {
		[`node_modules/${name}/package.json`]: JSON.stringify({
			name,
			version,
			type: 'module',
			exports: packageExports,
		}),
		...Object.fromEntries(
			exports.map((subpath) => [
				`node_modules/${name}/${subpath === '.' ? 'index.js' : `${subpath.slice(2)}.js`}`,
				'export {}\n',
			]),
		),
	}
}

function producerFixtureFiles(): Record<string, string> {
	return {
		'package.json': JSON.stringify({
			name: '@example/workbench-producer',
			private: true,
			type: 'module',
			devDependencies: {
				'@mantine/core': '9.7.4',
				'@mantine/hooks': '9.7.4',
				'@pluxel/workbench': '0.1.0',
				react: '19.3.0',
				'react-dom': '19.3.0',
			},
		}),
		'src/ui/manager.ts': 'export default () => ({ async render() {}, destroy() {} })\n',
		'src/ui/picker.ts': 'export default () => ({ async render() {}, destroy() {} })\n',
		...packageFiles('react', '19.3.0', ['.', './jsx-runtime', './jsx-dev-runtime']),
		...packageFiles('react-dom', '19.3.0', ['.', './client']),
		'node_modules/react/index.js': reactExportNames
			.map((name) => `export const ${name} = 'must-not-bundle-react-${name}'`)
			.join('\n'),
		...packageFiles('@mantine/core', '9.7.4', ['.']),
		...packageFiles('@mantine/hooks', '9.7.4', ['.']),
		...packageFiles('@pluxel/workbench', '0.1.0', ['.', './client', './react']),
	}
}

function nestedProducerFixtureFiles(): Record<string, string> {
	const nested: Record<string, string> = {
		'application/package.json': JSON.stringify({
			name: '@example/application',
			private: true,
			type: 'module',
		}),
		'application/pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
		'application/apps/host/package.json': JSON.stringify({
			name: '@example/host',
			private: true,
			type: 'module',
		}),
	}
	for (const [path, contents] of Object.entries(producerFixtureFiles())) {
		if (path.startsWith('node_modules/')) {
			nested[`application/${path}`] = contents
			nested[`external/producer/${path}`] = contents
		} else {
			nested[`external/producer/${path}`] = contents
		}
	}
	return nested
}

describe('Workbench Profile 1 shared compatibility contract', () => {
	it('rejects producer-local shared packages that disagree with the application winner', async () => {
		const files = nestedProducerFixtureFiles()
		files['external/producer/node_modules/@mantine/core/package.json'] = JSON.stringify({
			name: '@mantine/core',
			version: '9.5.0',
			type: 'module',
			exports: { '.': './index.js' },
		})
		await using fixture = await createFixture(files)
		const root = join(fixture.path, 'external/producer')

		await expect(
			buildWorkbenchFederationProducer({
				root,
				applicationRoot: join(fixture.path, 'application/apps/host'),
				plan: createPlan('producer-shared-mismatch'),
				outDir: join(root, 'artifact'),
				minify: false,
				packageMode: 'development',
			}),
		).rejects.toThrow('Profile 1 requires @mantine/core@9.7.4, resolved 9.5.0')
	})

	it('hard-fails when a producer-resolved platform shared version is not exact', async () => {
		const files = producerFixtureFiles()
		files['node_modules/@pluxel/workbench/package.json'] = JSON.stringify({
			name: '@pluxel/core',
			version: '',
			type: 'module',
			exports: {
				'.': './index.js',
				'./workbench': './workbench.js',
				'./client': './workbench/client.js',
				'./react': './workbench/react.js',
			},
		})
		await using fixture = await createFixture(files)

		expect(() => resolveWorkbenchFederationShared(fixture.path)).toThrow(
			'shared package has no exact version: @pluxel/workbench',
		)
	})

	it('rejects an installed Mantine version outside the fixed Workbench profile', async () => {
		const files = producerFixtureFiles()
		files['node_modules/@mantine/core/package.json'] = JSON.stringify({
			name: '@mantine/core',
			version: '9.5.0',
			type: 'module',
			exports: { '.': './index.js' },
		})
		await using fixture = await createFixture(files)

		expect(() => resolveWorkbenchFederationShared(fixture.path)).toThrow(
			'Profile 1 requires @mantine/core@9.7.4, resolved 9.5.0',
		)
	})

	it('requires the application to install every Shell-provided shared package', async () => {
		await using fixture = await createFixture(producerFixtureFiles())
		await rm(join(fixture.path, 'node_modules/@mantine/hooks'), {
			recursive: true,
			force: true,
		})

		expect(() => resolveWorkbenchFederationShared(fixture.path)).toThrow(
			'Profile 1 shared package is not installed: @mantine/hooks',
		)
	})
})
