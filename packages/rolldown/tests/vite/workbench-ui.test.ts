import { access, cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import {
	createWorkbenchFederationProducerPlan,
	WORKBENCH_FEDERATION_MANIFEST_FILE,
} from '@pluxel/core/federation'
import { parsePluginDefinitionAddress } from '@pluxel/core'
import type { Manifest } from '@module-federation/sdk'
import { createFixture, type FsFixture } from 'fs-fixture'
import { join } from 'pathe'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildWorkbenchFederationProducer as buildWorkbenchFederationProducerWithMode } from '../../src/workbench/ui'
import { validateWorkbenchFederationArtifact } from '../../src/workbench/artifact'
import { resolveWorkbenchFederationShared } from '../../src/workbench/build-contract'

const reactExportNames = Object.keys(createRequire(import.meta.url)('react')).filter(
	(name) => name !== 'default',
)

type DevelopmentBuildOptions = Omit<
	Parameters<typeof buildWorkbenchFederationProducerWithMode>[0],
	'packageMode'
>

const buildWorkbenchFederationProducer = (options: DevelopmentBuildOptions) =>
	buildWorkbenchFederationProducerWithMode({
		...options,
		packageMode: 'development',
	})

const definition = parsePluginDefinitionAddress({
	entry: { kind: 'package-root', packageName: '@example/workbench-producer' },
	exportName: 'WorkbenchProducerPlugin',
})

function createPlan(
	buildRevision = 'revision-a',
	producerDefinition = definition,
	managerEntry = 'src/ui/manager.ts',
) {
	return createWorkbenchFederationProducerPlan({
		definition: producerDefinition,
		buildRevision,
		entries: [
			{
				descriptor: { kind: 'attachment', owner: producerDefinition, key: 'picker' },
				bridgeEntryPath: 'src/ui/picker.ts',
			},
			{
				descriptor: { kind: 'view', owner: producerDefinition, key: 'manager' },
				bridgeEntryPath: managerEntry,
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
			devEngines: {
				packageManager: { name: 'pnpm', version: '>=11 <12', onFail: 'error' },
			},
			devDependencies: {
				'@mantine/core': '9.7.4',
				'@mantine/hooks': '9.7.4',
				'@pluxel/workbench': '0.1.0',
				react: '19.3.0',
				'react-dom': '19.3.0',
			},
		}),
		'tsconfig.json': JSON.stringify({
			compilerOptions: {
				declaration: true,
				module: 'ESNext',
				moduleResolution: 'Bundler',
				target: 'ES2022',
				strict: true,
			},
			include: ['src'],
		}),
		'src/ui/manager.ts': `
import { marker as mantineCoreMarker } from '@mantine/core'
import { marker as mantineHooksMarker } from '@mantine/hooks'
import { iconMarker } from 'transitive-react-consumer'
export const marker = 'profile-one-manager-' + mantineCoreMarker + mantineHooksMarker + iconMarker
export default () => ({ marker, async render() {}, destroy() {} })
`,
		'src/ui/picker.ts': `
export const marker = 'profile-one-picker'
export default () => ({ marker, async render() {}, destroy() {} })
`,
		...packageFiles('react', '19.3.0', ['.', './jsx-runtime', './jsx-dev-runtime']),
		...packageFiles('react-dom', '19.3.0', ['.', './client']),
		// The real Bridge implementation also participates in shared export analysis.
		// Keep its React surface complete while preserving sentinels for accidental bundling.
		'node_modules/react/index.js': reactExportNames
			.map(
				(name) =>
					`export const ${name} = 'must-not-bundle-react-${name === 'forwardRef' ? 'forward-ref' : name === 'createElement' ? 'create-element' : name}'`,
			)
			.join('\n'),
		'node_modules/react/index.d.ts': reactExportNames
			.map((name) => `export declare const ${name}: string`)
			.join('\n'),
		'node_modules/transitive-react-consumer/package.json': JSON.stringify({
			name: 'transitive-react-consumer',
			version: '0.1.0',
			type: 'module',
			exports: './index.js',
			types: './index.d.ts',
		}),
		'node_modules/transitive-react-consumer/index.js': [
			"import { forwardRef, createElement } from 'react'",
			"export const iconMarker = 'transitive-react-consumer-' + forwardRef + createElement",
			'',
		].join('\n'),
		'node_modules/transitive-react-consumer/index.d.ts':
			'export declare const iconMarker: string\n',
		...packageFiles('@mantine/core', '9.7.4', ['.']),
		...packageFiles('@mantine/hooks', '9.7.4', ['.']),
		'node_modules/@mantine/core/index.js': "export const marker = 'must-not-bundle-mantine-core'\n",
		'node_modules/@mantine/core/index.d.ts': 'export declare const marker: string\n',
		'node_modules/@mantine/hooks/index.js':
			"export const marker = 'must-not-bundle-mantine-hooks'\n",
		'node_modules/@mantine/hooks/index.d.ts': 'export declare const marker: string\n',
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

async function readJavaScriptOutput(outDir: string): Promise<string> {
	const entries = await readdir(outDir, { recursive: true })
	const sources = await Promise.all(
		entries
			.map(String)
			.filter((entry) => entry.endsWith('.js'))
			.map((entry) => readFile(join(outDir, entry), 'utf-8')),
	)
	return sources.join('\n')
}

describe('Workbench Profile 1 federation producer', () => {
	describe('shared development producer artifact', () => {
		let sharedFixture: FsFixture
		let sharedOutDir: string
		let sharedArtifactCacheDir: string
		let sharedManifestPath: string
		let originalManagerSource: string
		const sharedPlan = createPlan()

		beforeAll(async () => {
			const filesWithMarker = producerFixtureFiles()
			filesWithMarker['src/ui/manager.ts'] = filesWithMarker['src/ui/manager.ts']!.replace(
				'profile-one-manager-',
				'profile-one-manager-user-owned-@pluxel-workbench-full-shared-surface-',
			)
			originalManagerSource = filesWithMarker['src/ui/manager.ts']!
			sharedFixture = await createFixture(filesWithMarker)
			sharedOutDir = join(sharedFixture.path, 'artifact')
			sharedArtifactCacheDir = join(sharedFixture.path, '.pluxel/plugin-artifacts/workbench')
			const built = await buildWorkbenchFederationProducer({
				root: sharedFixture.path,
				plan: sharedPlan,
				outDir: sharedOutDir,
				artifactCacheDir: sharedArtifactCacheDir,
				minify: false,
			})
			sharedManifestPath = built.manifestPath
		}, 60_000)

		afterAll(async () => {
			await sharedFixture?.rm()
		})

		it('builds multiple Bridge exposes with a runtime-only development Manifest and Snapshot', async () => {
			await expect(access(sharedManifestPath)).resolves.toBeUndefined()
			const shared = resolveWorkbenchFederationShared(sharedFixture.path)
			const validation = await validateWorkbenchFederationArtifact(sharedOutDir, {
				plan: sharedPlan,
				compatibility: shared.compatibility,
				typeAssets: 'optional',
			})
			expect(validation.valid).toBe(true)
			if (validation.valid === false) throw new Error(validation.reason)
			expect(validation.snapshot.modules.map((entry) => entry.moduleName).sort()).toEqual([
				'views/manager',
				'views/picker',
			])
			expect(validation.manifest.shared).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						name: 'react',
						version: '19.3.0',
						requiredVersion: '19.3.0',
						singleton: true,
					}),
					expect.objectContaining({
						name: '@mantine/core',
						version: '9.7.4',
						requiredVersion: '9.7.4',
						singleton: true,
					}),
					expect.objectContaining({
						name: '@mantine/hooks',
						version: '9.7.4',
						requiredVersion: '9.7.4',
						singleton: true,
					}),
					expect.objectContaining({
						name: '@module-federation/bridge-react',
						version: '2.9.3',
						requiredVersion: '2.9.3',
						singleton: true,
					}),
					expect.objectContaining({
						name: '@pluxel/workbench',
						version: '0.1.0',
						requiredVersion: '0.1.0',
						singleton: true,
					}),
					expect.objectContaining({
						name: '@pluxel/workbench/internal/react',
						version: '0.1.0',
						requiredVersion: '0.1.0',
						singleton: true,
					}),
					expect.objectContaining({
						name: '@pluxel/workbench/react',
						version: '0.1.0',
						requiredVersion: '0.1.0',
						singleton: true,
					}),
				]),
			)

			const outputEntries = await readdir(sharedOutDir, { recursive: true })
			const files = outputEntries.map(String)
			expect(files).toContain('remoteEntry.js')
			expect(files.some((file) => file.endsWith('.zip'))).toBe(false)
			expect(files.some((file) => file.endsWith('.d.ts'))).toBe(false)
			const javascript = await Promise.all(
				files
					.filter((file) => file.endsWith('.js'))
					.map((file) => readFile(join(sharedOutDir, file), 'utf-8')),
			)
			expect(javascript.join('\n')).toContain('profile-one-manager')
			expect(javascript.join('\n')).toContain('profile-one-picker')
			expect(javascript.join('\n')).not.toContain('must-not-bundle-mantine-core')
			expect(javascript.join('\n')).not.toContain('must-not-bundle-mantine-hooks')
			expect(javascript.join('\n')).not.toContain('must-not-bundle-react-forward-ref')
			expect(javascript.join('\n')).not.toContain('must-not-bundle-react-create-element')
			expect(javascript.join('\n')).toContain('user-owned-@pluxel-workbench-full-shared-surface')
		})

		it('reuses a valid immutable revision and rejects a different plan at the same path', async () => {
			const immutableOutDir = join(sharedFixture.path, 'artifact-immutable')
			await cp(sharedOutDir, immutableOutDir, { recursive: true })
			const before = await readFile(
				join(immutableOutDir, WORKBENCH_FEDERATION_MANIFEST_FILE),
				'utf-8',
			)
			await expect(
				buildWorkbenchFederationProducerWithMode({
					root: sharedFixture.path,
					plan: sharedPlan,
					outDir: immutableOutDir,
					minify: false,
					packageMode: 'distribution',
				}),
			).rejects.toThrow('immutable producer revision already exists')

			try {
				await writeFile(
					join(sharedFixture.path, 'src/ui/manager.ts'),
					'throw new Error("must not rebuild")\n',
				)
				await expect(
					buildWorkbenchFederationProducer({
						root: sharedFixture.path,
						plan: sharedPlan,
						outDir: immutableOutDir,
						minify: false,
					}),
				).resolves.toMatchObject({ outDir: immutableOutDir })
				await expect(
					readFile(join(immutableOutDir, WORKBENCH_FEDERATION_MANIFEST_FILE), 'utf-8'),
				).resolves.toBe(before)

				await expect(
					buildWorkbenchFederationProducer({
						root: sharedFixture.path,
						plan: createPlan('revision-b'),
						outDir: immutableOutDir,
						minify: false,
					}),
				).rejects.toThrow('immutable producer revision already exists')
			} finally {
				await writeFile(join(sharedFixture.path, 'src/ui/manager.ts'), originalManagerSource)
			}
		})

		it('reuses a validated producer from artifactCacheDir after outDir is cleaned', async () => {
			const cleanedOutDir = join(sharedFixture.path, 'dist/workbench-restored')
			const before = await readFile(join(sharedOutDir, WORKBENCH_FEDERATION_MANIFEST_FILE), 'utf-8')
			try {
				// Overwrite source with a syntax error so a rebuild would fail if cache missed.
				await writeFile(
					join(sharedFixture.path, 'src/ui/manager.ts'),
					'export const = invalid syntax\n',
				)
				await expect(
					buildWorkbenchFederationProducer({
						root: sharedFixture.path,
						plan: sharedPlan,
						outDir: cleanedOutDir,
						artifactCacheDir: sharedArtifactCacheDir,
						minify: false,
					}),
				).resolves.toMatchObject({ outDir: cleanedOutDir })
				await expect(
					readFile(join(cleanedOutDir, WORKBENCH_FEDERATION_MANIFEST_FILE), 'utf-8'),
				).resolves.toBe(before)
			} finally {
				await writeFile(join(sharedFixture.path, 'src/ui/manager.ts'), originalManagerSource)
			}
		})

		it('rejects missing and escaping Manifest assets without scanning JavaScript source', async () => {
			const tamperedOutDir = join(sharedFixture.path, 'artifact-tampered')
			await cp(sharedOutDir, tamperedOutDir, { recursive: true })
			const shared = resolveWorkbenchFederationShared(sharedFixture.path)
			const manifestPath = join(tamperedOutDir, WORKBENCH_FEDERATION_MANIFEST_FILE)
			const manifest = JSON.parse(await readFile(manifestPath, 'utf-8')) as Manifest
			const exposedAsset = manifest.exposes.flatMap((expose) => expose.assets.js.sync)[0]
			expect(exposedAsset).toBeTypeOf('string')
			await rm(join(tamperedOutDir, exposedAsset!), { force: true })
			await expect(
				validateWorkbenchFederationArtifact(tamperedOutDir, {
					plan: sharedPlan,
					compatibility: shared.compatibility,
					typeAssets: 'optional',
				}),
			).resolves.toMatchObject({ valid: false, reason: `artifact asset missing: ${exposedAsset}` })

			manifest.metaData.remoteEntry.name = '../outside.js'
			await writeFile(manifestPath, JSON.stringify(manifest))
			await expect(
				validateWorkbenchFederationArtifact(tamperedOutDir, {
					plan: sharedPlan,
					compatibility: shared.compatibility,
					typeAssets: 'optional',
				}),
			).resolves.toMatchObject({
				valid: false,
				reason: 'invalid mf-manifest.json: federation manifest remote entry must be remoteEntry.js',
			})
		})
	})

	it('selects the explicit development or distribution package export graph', async () => {
		const files = producerFixtureFiles()
		files['src/ui/manager.ts'] = `
import { marker as selectedMarker } from 'conditional-workbench'
export const marker = 'conditional-export-' + selectedMarker
export default () => ({ marker, async render() {}, destroy() {} })
`
		files['src/ui/manager-development.ts'] = `
import { marker as selectedMarker, type DevelopmentContract } from 'conditional-workbench'
const contract: DevelopmentContract = { mode: 'development' }
export const marker = 'conditional-export-' + selectedMarker + contract.mode
export default () => ({ marker, async render() {}, destroy() {} })
`
		files['node_modules/conditional-workbench/package.json'] = JSON.stringify({
			name: 'conditional-workbench',
			version: '0.1.0',
			type: 'module',
			exports: {
				'.': {
					'@pluxel/hmr': './source.js',
					default: './distribution.js',
				},
			},
		})
		files['node_modules/conditional-workbench/source.js'] =
			"export const marker = 'selected-workbench-source-export'\n"
		files['node_modules/conditional-workbench/source.d.ts'] = [
			'export declare const marker: string',
			"export type DevelopmentContract = { mode: 'development' }",
			'',
		].join('\n')
		files['node_modules/conditional-workbench/distribution.js'] =
			"export const marker = 'selected-workbench-distribution-export'\n"
		files['node_modules/conditional-workbench/distribution.d.ts'] =
			'export declare const marker: string\n'
		await using fixture = await createFixture(files)

		const developmentOutDir = join(fixture.path, 'artifact-development')
		const distributionOutDir = join(fixture.path, 'artifact-distribution')
		await Promise.all([
			buildWorkbenchFederationProducerWithMode({
				root: fixture.path,
				plan: createPlan('conditional-development', definition, 'src/ui/manager-development.ts'),
				outDir: developmentOutDir,
				minify: false,
				packageMode: 'development',
			}),
			buildWorkbenchFederationProducerWithMode({
				root: fixture.path,
				plan: createPlan('conditional-distribution'),
				outDir: distributionOutDir,
				minify: false,
				packageMode: 'distribution',
			}),
		])

		const [developmentJavaScript, distributionJavaScript] = await Promise.all([
			readJavaScriptOutput(developmentOutDir),
			readJavaScriptOutput(distributionOutDir),
		])
		const distributionEntries = await readdir(distributionOutDir, { recursive: true })
		const distributionFiles = distributionEntries.map(String)
		expect(developmentJavaScript).toContain('selected-workbench-source-export')
		expect(developmentJavaScript).not.toContain('selected-workbench-distribution-export')
		expect(distributionJavaScript).toContain('selected-workbench-distribution-export')
		expect(distributionJavaScript).not.toContain('selected-workbench-source-export')
		expect(distributionFiles.some((file) => file.endsWith('.zip'))).toBe(true)
		expect(distributionFiles.some((file) => file.endsWith('.d.ts'))).toBe(true)
	}, 60_000)

	it('compiles cold source shared packages with production conditions and required types', async () => {
		const files = producerFixtureFiles()
		files['node_modules/@pluxel/workbench/package.json'] = JSON.stringify({
			name: '@pluxel/workbench',
			version: '0.1.0',
			type: 'module',
			exports: Object.fromEntries(
				['.', './client', './react', './internal/react'].map((subpath) => [
					subpath,
					{
						'@pluxel/source': './source.ts',
						default: './dist/missing.js',
					},
				]),
			),
		})
		files['node_modules/@pluxel/workbench/source.ts'] =
			"export const coldShared: string = 'must-not-bundle-cold-shared-source'\n"
		files['node_modules/production-condition/package.json'] = JSON.stringify({
			name: 'production-condition',
			version: '0.1.0',
			type: 'module',
			exports: { development: './development.ts', production: './production.ts' },
		})
		files['node_modules/production-condition/production.ts'] =
			"export const mode = 'production-condition-selected'\n"
		files['node_modules/production-condition/development.ts'] =
			"export const mode = 'must-not-select-development-condition'\n"
		files['src/ui/manager.ts'] = `
import { coldShared } from '@pluxel/workbench/react'
import { mode } from 'production-condition'
export const marker: string = coldShared + mode
export default () => ({ marker, async render() {}, destroy() {} })
`
		await using fixture = await createFixture(files)
		const outDir = join(fixture.path, 'artifact-source')
		await buildWorkbenchFederationProducerWithMode({
			root: fixture.path,
			plan: createPlan('cold-source'),
			outDir,
			minify: false,
			packageMode: 'source',
		})
		const javascript = await readJavaScriptOutput(outDir)
		expect(javascript).toContain('production-condition-selected')
		expect(javascript).not.toContain('must-not-select-development-condition')
		expect(javascript).not.toContain('must-not-bundle-cold-shared-source')
		const entries = await readdir(outDir, { recursive: true })
		const output = entries.map(String)
		expect(output.some((file) => file.endsWith('.zip'))).toBe(true)
		expect(output.some((file) => file.endsWith('.d.ts'))).toBe(true)

		await expect(
			buildWorkbenchFederationProducerWithMode({
				root: fixture.path,
				plan: createPlan('cold-distribution'),
				outDir: join(fixture.path, 'artifact-distribution'),
				packageMode: 'distribution',
			}),
		).rejects.toThrow(/coldShared/u)
	}, 60_000)

	it('builds distinct producers concurrently without process-local state leakage', async () => {
		const files = producerFixtureFiles()
		files['src/ui/manager.ts'] = `
export const marker = 'concurrent-producer-first'
export default () => ({ marker, async render() {}, destroy() {} })
`
		files['src/ui/manager-second.ts'] = `
export const marker = 'concurrent-producer-second'
export default () => ({ marker, async render() {}, destroy() {} })
`
		await using fixture = await createFixture(files)
		const firstDefinition = parsePluginDefinitionAddress({
			entry: { kind: 'package-root', packageName: '@example/concurrent-first' },
			exportName: 'ConcurrentFirstPlugin',
		})
		const secondDefinition = parsePluginDefinitionAddress({
			entry: { kind: 'package-root', packageName: '@example/concurrent-second' },
			exportName: 'ConcurrentSecondPlugin',
		})
		const firstOutDir = join(fixture.path, 'artifact-first')
		const secondOutDir = join(fixture.path, 'artifact-second')
		await Promise.all([
			buildWorkbenchFederationProducer({
				root: fixture.path,
				plan: createPlan('concurrent-a', firstDefinition),
				outDir: firstOutDir,
				minify: false,
			}),
			buildWorkbenchFederationProducer({
				root: fixture.path,
				plan: createPlan('concurrent-b', secondDefinition, 'src/ui/manager-second.ts'),
				outDir: secondOutDir,
				minify: false,
			}),
		])

		const [firstJavaScript, secondJavaScript] = await Promise.all([
			readJavaScriptOutput(firstOutDir),
			readJavaScriptOutput(secondOutDir),
		])
		expect(firstJavaScript).toContain('concurrent-producer-first')
		expect(firstJavaScript).not.toContain('concurrent-producer-second')
		expect(secondJavaScript).toContain('concurrent-producer-second')
		expect(secondJavaScript).not.toContain('concurrent-producer-first')
	}, 60_000)

	it('inspects fixed shared exports from the application root for a nested producer without local Mantine', async () => {
		const files = nestedProducerFixtureFiles()
		files['external/producer/src/ui/manager.ts'] = `
import { iconMarker } from 'transitive-react-consumer'
export const marker = 'producer-with-host-mantine-' + iconMarker
export default () => ({ marker, async render() {}, destroy() {} })
`
		delete files['external/producer/node_modules/@mantine/core/package.json']
		delete files['external/producer/node_modules/@mantine/core/index.js']
		delete files['external/producer/node_modules/@mantine/core/index.d.ts']
		delete files['external/producer/node_modules/@mantine/hooks/package.json']
		delete files['external/producer/node_modules/@mantine/hooks/index.js']
		delete files['external/producer/node_modules/@mantine/hooks/index.d.ts']
		await using fixture = await createFixture(files)
		const root = join(fixture.path, 'external/producer')
		const applicationRoot = join(fixture.path, 'application/apps/host')
		const outDir = join(root, 'artifact')

		await buildWorkbenchFederationProducer({
			root,
			applicationRoot,
			plan: createPlan('nested-application-root'),
			outDir,
			minify: false,
		})

		await expect(access(join(outDir, 'mf-manifest.json'))).resolves.toBeUndefined()
		const javascript = await readJavaScriptOutput(outDir)
		expect(javascript).toContain('transitive-react-consumer')
		expect(javascript).not.toContain('must-not-bundle-react-forward-ref')
		expect(javascript).not.toContain('must-not-bundle-react-create-element')
	}, 60_000)

	it('rejects host-owned Mantine core styles and syntax failures without publishing candidates', async () => {
		const files = producerFixtureFiles()
		files['src/ui/manager-style.ts'] = `
import '@mantine/core/styles.css?inline'
export default () => ({ async render() {}, destroy() {} })
`
		files['src/ui/manager-syntax.ts'] = 'export default {\n'
		files['node_modules/@mantine/core/styles.css'] = '.must-not-bundle { color: red; }\n'
		await using fixture = await createFixture(files)
		const styleOutDir = join(fixture.path, 'artifact-style')
		const syntaxOutDir = join(fixture.path, 'artifact-syntax')

		const styleDefinition = parsePluginDefinitionAddress({
			entry: { kind: 'package-root', packageName: '@example/workbench-style-failure' },
			exportName: 'StyleFailurePlugin',
		})
		const syntaxDefinition = parsePluginDefinitionAddress({
			entry: { kind: 'package-root', packageName: '@example/workbench-syntax-failure' },
			exportName: 'SyntaxFailurePlugin',
		})

		await Promise.all([
			expect(
				buildWorkbenchFederationProducer({
					root: fixture.path,
					plan: createPlan('style-failure', styleDefinition, 'src/ui/manager-style.ts'),
					outDir: styleOutDir,
					minify: false,
				}),
			).rejects.toThrow('Mantine core styles are provided once by the Workbench Shell'),
			expect(
				buildWorkbenchFederationProducer({
					root: fixture.path,
					plan: createPlan('syntax-failure', syntaxDefinition, 'src/ui/manager-syntax.ts'),
					outDir: syntaxOutDir,
					minify: false,
				}),
			).rejects.toThrow('Build failed'),
		])
		await expect(access(styleOutDir)).rejects.toMatchObject({ code: 'ENOENT' })
		await expect(access(syntaxOutDir)).rejects.toMatchObject({ code: 'ENOENT' })
		await expect(
			readdir(fixture.path).then((entries) =>
				entries.filter((entry) => entry.includes('.candidate-')),
			),
		).resolves.toEqual([])
	}, 60_000)

	it('recovers cleanly from corrupt artifactCacheDir entries and concurrent commits without ENOTEMPTY', async () => {
		await using fixture = await createFixture(producerFixtureFiles())
		const plan = createPlan('concurrent-commit')
		const artifactCacheDir = join(fixture.path, '.cache/workbench')
		const outDirA = join(fixture.path, 'artifact-a')

		// Concurrent builds targeting the exact same outDir and artifactCacheDir must both succeed.
		const [res1, res2] = await Promise.all([
			buildWorkbenchFederationProducer({
				root: fixture.path,
				plan,
				outDir: outDirA,
				artifactCacheDir,
				minify: false,
			}),
			buildWorkbenchFederationProducer({
				root: fixture.path,
				plan,
				outDir: outDirA,
				artifactCacheDir,
				minify: false,
			}),
		])
		expect(res1.outDir).toBe(outDirA)
		expect(res2.outDir).toBe(outDirA)

		// Corrupt the committed cache entry by removing its stamp while leaving non-empty files
		// behind (which previously caused ENOTEMPTY on rename onto the existing cache directory).
		const producerCacheRoot = join(artifactCacheDir, plan.producer)
		const cacheEntries = await readdir(producerCacheRoot)
		expect(cacheEntries).toHaveLength(1)
		const cachedRevisionDir = join(producerCacheRoot, cacheEntries[0]!)
		await rm(join(cachedRevisionDir, 'pluxel-producer.json'), { force: true })
		await mkdir(join(cachedRevisionDir, 'leftover'), { recursive: true })
		await writeFile(join(cachedRevisionDir, 'leftover/corrupt.txt'), 'stale\n')

		const outDirB = join(fixture.path, 'artifact-b')
		await buildWorkbenchFederationProducer({
			root: fixture.path,
			plan,
			outDir: outDirB,
			artifactCacheDir,
			minify: false,
		})

		await expect(access(join(outDirB, WORKBENCH_FEDERATION_MANIFEST_FILE))).resolves.toBeUndefined()
		await expect(stat(join(cachedRevisionDir, 'leftover/corrupt.txt'))).rejects.toMatchObject({
			code: 'ENOENT',
		})
		const remainingCacheDirs = await readdir(producerCacheRoot)
		expect(
			remainingCacheDirs.filter(
				(entry) => entry.includes('.candidate-') || entry.includes('.stale-'),
			),
		).toEqual([])
	}, 60_000)

	it('ignores root/.env files when building a portable Workbench producer bundle', async () => {
		const files = producerFixtureFiles()
		files['.env'] = 'VITE_WORKBENCH_LEAK=should-not-inline\n'
		files['src/ui/manager.ts'] = `
export const leaked = import.meta.env?.VITE_WORKBENCH_LEAK ?? 'isolated'
export default () => ({ leaked, async render() {}, destroy() {} })
`
		await using fixture = await createFixture(files)
		const outDir = join(fixture.path, 'artifact-env-isolated')

		await buildWorkbenchFederationProducer({
			root: fixture.path,
			plan: createPlan('env-isolated'),
			outDir,
			minify: false,
		})

		const javascript = await readJavaScriptOutput(outDir)
		expect(javascript).not.toContain('should-not-inline')
	}, 60_000)
})
