import { createHash } from 'node:crypto'
import { assertWorkbenchApplicationRuntime } from '@pluxel/host/internal/shared-runtime'
import { readSourceExportEntries } from '../source-exports'
import { safeReadManifest } from '../workspace/manifest'
import { applicationCatalogHash } from './application-hash'
import { createDistributionManifest } from '../distribution'
import { resolveLintGroups } from '../lint/manifest'
import { resolveWithOxc } from '../resolver/oxc'
import { targetResolvePlugin } from '../targets/resolve-plugin'
import { cp, mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { Plugin } from 'rolldown'
import type { UserConfig } from 'vite-plus/pack'
import {
	createPluginBuildPipeline,
	type PluginBuildPipeline,
	type PluginBuildPipelineOptions,
} from './pipeline'
import { validateWorkbenchCapnwebPeer } from './workbench-peer'
import { deployEnvPlugin } from '../compiler/deploy-env/plugin'
import {
	createPrebuildPlugin,
	validatePrebuildContributors,
	type PluxelPrebuildContributor,
} from '../prebuild'
import {
	renderStaticApplicationEnvironmentExample,
	writeStaticConfigEnvironmentExample,
} from './environment-output'

const bootstrap = '\0pluxel:modules-application'

/** Keep package imports external and compile local modules with the existing Plugin pipeline. */
export async function createModulesApplicationConfig(options: {
	entry: string
	cwd?: string
	outDir?: string
	variant?: 'headless' | 'workbench'
	minify?: boolean
	sourcemap?: boolean
	lint?: PluginBuildPipelineOptions['lint']
	prebuild?: readonly PluxelPrebuildContributor[]
	tsconfigDecorators?: PluginBuildPipelineOptions['tsconfigDecorators']
}): Promise<Omit<UserConfig, 'inputOptions'> & Pick<PluginBuildPipeline, 'inputOptions'>> {
	const root = resolve(options.cwd ?? process.cwd())
	const prebuildContributors = validatePrebuildContributors(
		options.prebuild,
		'[pluxel:modules] prebuild',
	)
	const entry = resolve(root, options.entry)
	const outDir = resolve(root, options.outDir ?? 'dist')
	const manifest = (await safeReadManifest(root)) ?? {}
	for (const field of ['name', 'version'] as const)
		if (
			manifest[field] !== undefined &&
			(typeof manifest[field] !== 'string' || !manifest[field].trim())
		)
			throw new TypeError(
				`[pluxel:modules] ${root}/package.json ${field} must be a non-empty string`,
			)
	for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) {
		const ranges = manifest[field]
		if (
			ranges !== undefined &&
			(!ranges ||
				typeof ranges !== 'object' ||
				Array.isArray(ranges) ||
				Object.values(ranges).some((value) => typeof value !== 'string' || !value.trim()))
		)
			throw new TypeError(
				`[pluxel:modules] ${root}/package.json ${field} must map package names to non-empty ranges`,
			)
	}
	const peerMetadata = manifest.peerDependenciesMeta
	if (
		peerMetadata !== undefined &&
		(!peerMetadata ||
			typeof peerMetadata !== 'object' ||
			Array.isArray(peerMetadata) ||
			Object.values(peerMetadata).some(
				(value) =>
					!value ||
					typeof value !== 'object' ||
					Array.isArray(value) ||
					(value.optional !== undefined && typeof value.optional !== 'boolean') ||
					(value.dev !== undefined && typeof value.dev !== 'boolean'),
			))
	)
		throw new TypeError(
			`[pluxel:modules] ${root}/package.json peerDependenciesMeta must map package names to peer metadata`,
		)
	const metadata = manifest.pluxel === undefined ? {} : manifest.pluxel
	if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
		throw new TypeError(`[pluxel:modules] ${root}/package.json pluxel must be an object`)
	const lint = resolveLintGroups({
		manifest,
		packageJsonPath: resolve(root, 'package.json'),
		lint: options.lint,
	})
	const pipeline = createPluginBuildPipeline({
		root,
		lint,
		runtime: { target: 'node', catalog: 'open' },
		tsconfigDecorators: options.tsconfigDecorators,
		artifactBuildDir: relative(root, outDir),
		workbench:
			options.variant === 'headless'
				? false
				: { buildDir: relative(root, outDir), minify: options.minify },
		node: { minify: options.minify },
	})
	const entries = new Map<string, string>([['app', bootstrap]])
	const exportEntries = new Map<string, string>([['./app', bootstrap]])
	const publicSources =
		manifest.exports === undefined
			? new Map<string, string>()
			: readSourceExportEntries(
					manifest.exports,
					root,
					(message) => {
						throw new TypeError(`[pluxel:modules] ${root}/package.json: ${message}`)
					},
					false,
				)
	for (const [subpath, sourceFile] of publicSources) {
		if (
			!/^(?:\.|\.\/[\w./-]+)$/.test(subpath) ||
			subpath
				.split('/')
				.slice(1)
				.some((part) => !part || part === '.' || part === '..')
		)
			throw new TypeError(`[pluxel:modules] public source export must be explicit: ${subpath}`)
		const name = subpath === '.' ? 'index' : subpath.slice(2)
		if (name === 'app')
			throw new TypeError('[pluxel:modules] ./app is reserved for the application factory')
		if (entries.has(name))
			throw new TypeError(
				`[pluxel:modules] public export ${subpath} conflicts with output entry ${name}.mjs`,
			)
		const sourceRelative = relative(root, sourceFile)
		if (isAbsolute(sourceRelative) || sourceRelative === '..' || sourceRelative.startsWith('../'))
			throw new TypeError(`[pluxel:modules] public source export escapes its package: ${subpath}`)
		entries.set(name, sourceFile)
		exportEntries.set(subpath, sourceFile)
	}
	let environmentExample: string | undefined
	let ownedExample = false
	let applicationCapnweb: string | undefined
	const assembly: Plugin = {
		name: 'pluxel-modules-application',
		buildStart() {
			if (options.variant === 'headless') return
			const host = resolveWithOxc(dirname(entry), '@pluxel/host/package.json', {
				conditionNames: ['node', 'import', 'default'],
			})
			if (!host) this.error(`[pluxel:modules] Cannot resolve the external Host from ${entry}`)
			applicationCapnweb = assertWorkbenchApplicationRuntime(entry, host.path)
		},
		resolveId(id) {
			if (id === bootstrap) return bootstrap
			if (id.startsWith('@oxc-project/runtime/helpers/'))
				return resolveWithOxc(import.meta.dirname, id)?.path ?? null
			return null
		},
		load(id) {
			if (id !== bootstrap) return null
			return `import application from ${JSON.stringify(entry)};
export * from ${JSON.stringify(entry)};
import { recordLoadedHostApplication } from '@pluxel/host/internal';
recordLoadedHostApplication(application, import.meta.url);
export default application;`
		},
		async generateBundle(_output, bundle) {
			const modules = Object.values(bundle)
				.filter((item) => item.type === 'chunk')
				.flatMap((item) => (item.type === 'chunk' ? item.moduleIds : []))
			for (const file of modules) {
				if (
					file.startsWith('\0') ||
					file.replaceAll('\\', '/').includes('/node_modules/@oxc-project/runtime/')
				)
					continue
				const path = relative(root, file)
				if (
					isAbsolute(path) ||
					path === '..' ||
					path.startsWith('../') ||
					path.split(/[\\/]/).includes('node_modules')
				)
					this.error(`[pluxel:modules] bundled a module across its package boundary: ${file}`)
			}
			const chunks = Object.values(bundle)
				.filter((item) => item.type === 'chunk')
				.sort((a, b) => a.fileName.localeCompare(b.fileName))
			for (const chunk of chunks)
				if (!chunk.fileName.endsWith('.mjs'))
					this.error(`[pluxel:modules] compiled modules require .mjs output: ${chunk.fileName}`)
			const exports: Record<string, string> = {}
			for (const [subpath, source] of exportEntries) {
				const chunk = chunks.find((item) => item.isEntry && item.facadeModuleId === source)
				if (!chunk) this.error(`[pluxel:modules] missing output entry for public export ${subpath}`)
				exports[subpath] = `./${chunk.fileName}`
			}
			const workbenchTargets =
				options.variant === 'headless' ? [] : await pipeline.semantics.workbenchCompilations()
			const workbenchCapnweb =
				workbenchTargets.length > 0
					? await validateWorkbenchCapnwebPeer(resolve(root, 'package.json'))
					: undefined
			this.emitFile({
				type: 'asset',
				fileName: 'pluxel-modules.json',
				source:
					JSON.stringify({
						version: 1,
						definitions: pipeline.semantics
							.definitions()
							.filter((item) => item.kind === 'plugin')
							.map((item) => item.definition),
						modules: chunks.map((chunk) => ({
							file: chunk.fileName,
							sha256: createHash('sha256').update(chunk.code).digest('hex'),
						})),
					}) + '\n',
			})
			this.emitFile({
				type: 'asset',
				fileName: 'pluxel-deployment.json',
				source:
					JSON.stringify({
						version: 1,
						kind: 'pluxel-modules-application',
						application: {
							name: manifest.name ?? 'pluxel-application',
							catalogHash: applicationCatalogHash(bundle),
						},
						server: {
							target: 'node',
							entry: exports['./app']!.slice(2),
							runtimeClosure: 'packages',
						},
						capabilities: {
							workbench: { included: (options.variant ?? 'workbench') === 'workbench' },
						},
					}) + '\n',
			})
			this.emitFile({
				type: 'asset',
				fileName: 'package.json',
				source:
					JSON.stringify(
						{
							name: manifest.name,
							version: manifest.version,
							type: 'module',
							exports,
							dependencies: applicationCapnweb
								? { ...manifest.dependencies, capnweb: applicationCapnweb }
								: manifest.dependencies,
							optionalDependencies: manifest.optionalDependencies,
							peerDependencies: manifest.peerDependencies,
							peerDependenciesMeta: manifest.peerDependenciesMeta,
							pluxel: {
								...metadata,
								artifactRoot: '.',
								nodeArtifacts: true,
								control: './control/manifest.json',
								workbenchArtifacts: (options.variant ?? 'workbench') === 'workbench',
								workbenchCapnweb,
								modules: { version: 1 },
							},
						},
						null,
						2,
					) + '\n',
			})
		},
		writeBundle: {
			order: 'post',
			async handler(_, bundle) {
				ownedExample = await writeStaticConfigEnvironmentExample({
					outDir,
					bundle,
					content: environmentExample,
					ownedExisting: ownedExample,
				})
				if ((options.variant ?? 'workbench') === 'workbench') {
					const workbench = resolveWithOxc(root, '@pluxel/workbench/package.json', {
						conditionNames: ['node', 'import', 'default'],
					})
					if (!workbench) throw new Error('[pluxel:modules] Workbench shell package is unavailable')
					await mkdir(resolve(outDir, 'workbench'), { recursive: true })
					await cp(
						resolve(dirname(workbench.path), 'dist/public'),
						resolve(outDir, 'workbench/public'),
						{ recursive: true },
					)
				}
			},
		},
	}
	return {
		name: 'pluxel:modules-application',
		cwd: root,
		entry: Object.fromEntries(entries),
		outDir,
		platform: 'node',
		target: 'node26',
		format: 'esm',
		fixedExtension: true,
		dts: false,
		clean: true,
		minify: options.minify ?? true,
		sourcemap: options.sourcemap ?? false,
		treeshake: true,
		deps: { onlyBundle: false },
		hooks: {
			'build:done': async ({ options: resolved }) => {
				await createDistributionManifest(resolved.outDir)
			},
		},
		inputOptions: {
			...pipeline.inputOptions,
			resolve: { conditionNames: ['node', 'import', 'module', 'production', 'default'] },
		},
		plugins: [
			targetResolvePlugin(
				'node',
				(id) =>
					!id.startsWith('@oxc-project/runtime/helpers/') &&
					!id.startsWith('.') &&
					!id.startsWith('#') &&
					!isAbsolute(id) &&
					!id.startsWith('\0'),
			),
			deployEnvPlugin({
				entry,
				requireStaticPlugins: false,
				onDeclaration: (facts) => {
					environmentExample = renderStaticApplicationEnvironmentExample(facts.environmentExample)
				},
			}),
			...pipeline.plugins,
			...(prebuildContributors
				? [
						createPrebuildPlugin({
							instanceId: 'modules',
							getRoot: () => root,
							runtime: { target: 'node', catalog: 'open' },
							contributors: prebuildContributors,
							getPlugins: () =>
								pipeline.semantics
									.definitions()
									.filter((d) => d.kind === 'plugin')
									.map((d) => d.definition),
						}) as Plugin,
					]
				: []),
			assembly,
		],
	}
}
