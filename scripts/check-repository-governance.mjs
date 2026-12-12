import { lstatSync, statSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { declaresConcretePlugin } from '../packages/rolldown/src/compiler/plugin-ast.ts'
import { parseSync, Visitor } from 'vite'
import { parse } from 'yaml'

import {
	isFrameworkReleasePackage,
	isPublishablePackage,
	officialPluginsRepository,
	rootWorkspaceDependencyErrors,
	packagesRequiringInitialMajor,
	releasePackageErrors,
	workspaceOnlyDependencyErrors,
	repositoryPackages,
} from './repository-packages.mjs'
import { paper } from './tegami.mts'

const root = resolve(import.meta.dirname, '..')
const repositoryUrl = 'https://github.com/PluxelJS/pluxel'
const expectedLicense = 'AGPL-3.0-only'
const sourcePeerRange = 'workspace:^'
const dependencyFields = [
	'dependencies',
	'devDependencies',
	'optionalDependencies',
	'peerDependencies',
]
const publishedDependencyFields = ['dependencies', 'optionalDependencies', 'peerDependencies']
// Foundation packages cannot grow upward even when that would not yet create a cycle.
const foundationDependencies = new Map([
	['@pluxel/context', new Set()],
	['@pluxel/core', new Set()],
	['@pluxel/commands', new Set(['@pluxel/core'])],
	['@pluxel/host', new Set(['@pluxel/core', 'valibot-form'])],
	['@pluxel/host-vite', new Set(['@pluxel/core', '@pluxel/host', '@pluxel/rolldown'])],
])
// Keep the few composition boundaries explicit; package ownership need not form a DAG.
const serviceCompositionFiles = new Set(
	['preset.ts', 'vite.ts', 'development/service-development.ts'].map((file) =>
		resolve(root, 'packages/services/src', file),
	),
)
// This metadata-only source entry is bundled into Rolldown, including declarations.
// The toolchain needs Host at development time, without a runtime Host dependency.
const inlinedFrameworkEntries = new Map([
	['@pluxel/rolldown', new Set(['@pluxel/host/internal/shared-runtime'])],
])

const errors = []

const packageManifests = repositoryPackages.filter(({ kind }) => kind !== 'vendor')
const rootManifest = packageManifests.find(({ kind }) => kind === 'root')?.manifest
if (!rootManifest) throw new Error('repository package inventory is missing the root package')
// Keep workspace tools owned by their consuming packages; root CLI access uses a native Vite task.
const workspaceNames = new Set(
	packageManifests.filter(({ kind }) => kind !== 'root').map(({ manifest }) => manifest.name),
)
errors.push(...rootWorkspaceDependencyErrors(rootManifest, packageManifests))
const rootLicense = await readFile(resolve(root, 'LICENSE'), 'utf8')
const miseConfig = await readFile(resolve(root, 'mise.toml'), 'utf8')
const pnpmLock = await readFile(resolve(root, 'pnpm-lock.yaml'), 'utf8')

for (const [tool, requiredMajor] of [
	['node', 24],
	['pnpm', 11],
	['"github:voidzero-dev/vite-plus"', 1],
	['hk', 2],
	['pitchfork', 2],
]) {
	const configured = new RegExp(`^${tool}\\s*=\\s*["']([^"']+)["']`, 'm').exec(miseConfig)?.[1]
	if (!isSemver(configured)) {
		errors.push(`mise.toml ${tool} must pin an exact semver, got ${configured}`)
		continue
	}
	const major = Number(configured.split('.')[0])
	if (tool === 'node' && major < requiredMajor) {
		errors.push(`mise.toml node must be at least major ${requiredMajor}, got ${configured}`)
	}
	if (tool === 'pnpm' && major !== requiredMajor) {
		errors.push(`mise.toml pnpm must stay on major ${requiredMajor}, got ${configured}`)
	}
}
if (/^bun\s*=/m.test(miseConfig)) {
	errors.push('mise.toml must not configure Bun; repository scripts use Node.js')
}
if (rootManifest.repository?.url !== repositoryUrl) {
	errors.push(`root repository.url must be ${repositoryUrl}`)
}
if (rootManifest.license !== expectedLicense) {
	errors.push(`root package license must be ${expectedLicense}`)
}
const pnpmVersion = /^pnpm\s*=\s*["']([^"']+)["']/m.exec(miseConfig)?.[1]
if (rootManifest.packageManager !== `pnpm@${pnpmVersion}`) {
	errors.push('root packageManager must match the exact pnpm version in mise.toml')
}
if (!isSemver(rootManifest.devDependencies?.tegami)) {
	errors.push('root devDependencies.tegami must pin an exact semver')
}
if (/^\s+packageManagerDependencies:/m.test(pnpmLock)) {
	errors.push(
		'pnpm-lock.yaml must not pin pnpm; packageManager and mise.toml own the package manager version',
	)
}
if (rootManifest.workspaces !== undefined) {
	errors.push(
		'package.json#workspaces duplicates pnpm-workspace.yaml; keep one workspace authority',
	)
}
if (Object.keys(rootManifest.dependencies ?? {}).length > 0) {
	errors.push('the root package must not own runtime dependencies; declare them in each consumer')
}

const workspaceSource = await readFile(resolve(root, 'pnpm-workspace.yaml'), 'utf8')
const workspace = parse(workspaceSource)
const reactVersion = workspace.catalogs?.frontend?.react
if (
	typeof reactVersion !== 'string' ||
	!isSemver(reactVersion) ||
	reactVersion.includes('-') ||
	workspace.catalogs?.frontend?.['react-dom'] !== reactVersion
) {
	errors.push(
		'React and ReactDOM must pin the same exact stable version for the precompiled Workbench MF shared contract; ranges can install a version different from the published assets',
	)
}
const vitePlusVersion = /^"github:voidzero-dev\/vite-plus"\s*=\s*["']([^"']+)["']/m.exec(
	miseConfig,
)?.[1]
if (
	workspace.catalogs?.build?.['vite-plus'] !== vitePlusVersion ||
	workspace.peerDependencyRules?.allowedVersions?.vite !== vitePlusVersion ||
	workspace.catalogs?.build?.vite !== `npm:@voidzero-dev/vite-plus-core@${vitePlusVersion}` ||
	workspace.overrides?.['vite@*'] !== `npm:@voidzero-dev/vite-plus-core@${vitePlusVersion}`
) {
	errors.push(
		'mise Vite+, the vite-plus catalog, Vite Core aliases and peer allowance must pin the same version',
	)
}
const workspacePatterns = new Set(workspace.packages)
for (const pattern of ['packages/*', 'plugins/*', 'plugins/*/*']) {
	if (!workspacePatterns.has(pattern)) errors.push(`workspace is missing ${pattern}`)
}
for (const container of ['apps', 'projects']) {
	if (
		lstatSync(resolve(root, container), { throwIfNoEntry: false })?.isDirectory() &&
		!workspacePatterns.has(`${container}/*`)
	)
		errors.push(`workspace is missing ${container}/*`)
}

const catalogSpecifiers = new Map()
for (const [name] of Object.entries(workspace.catalog ?? {})) {
	catalogSpecifiers.set(name, new Set(['catalog:']))
}
for (const [catalogName, catalog] of Object.entries(workspace.catalogs ?? {})) {
	for (const name of Object.keys(catalog ?? {})) {
		const specifiers = catalogSpecifiers.get(name) ?? new Set()
		specifiers.add(`catalog:${catalogName}`)
		catalogSpecifiers.set(name, specifiers)
	}
}
if (catalogSpecifiers.size === 0) {
	errors.push('pnpm-workspace.yaml must define at least one catalog')
}

const packageNames = packageManifests.map(({ manifest }) => manifest.name).filter(Boolean)
if (new Set(packageNames).size !== packageNames.length) {
	errors.push('repository package names must be unique')
}
const publicPackages = packageManifests.filter(isPublishablePackage)
const frameworkReleasePackages = publicPackages.filter(isFrameworkReleasePackage)
errors.push(...releasePackageErrors(packageManifests))
errors.push(...workspaceOnlyDependencyErrors(packageManifests))
const publishedDependencies = new Map(
	packageManifests
		.filter(({ kind }) => kind !== 'root')
		.map(({ manifest }) => [
			manifest.name,
			new Set(
				publishedDependencyFields.flatMap((field) =>
					Object.keys(manifest[field] ?? {}).filter((name) => workspaceNames.has(name)),
				),
			),
		]),
)
const publicVersions = new Map(
	publicPackages.map(({ manifest }) => [manifest.name, manifest.version]),
)
if (publicPackages.length === 0) errors.push('no public packages found under packages/ or plugins/')

const pendingChangelogFiles = await readdir(resolve(root, '.tegami'))
for (const filename of pendingChangelogFiles) {
	if (!filename.endsWith('.md')) continue
	const source = await readFile(resolve(root, '.tegami', filename), 'utf8')
	const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)
	if (!frontmatter) {
		errors.push(`.tegami/${filename}: missing fenced YAML front matter`)
		continue
	}
	try {
		const metadata = parse(frontmatter[1])
		if (
			!metadata?.packages ||
			typeof metadata.packages !== 'object' ||
			Array.isArray(metadata.packages) ||
			Object.keys(metadata.packages).length === 0
		)
			errors.push(`.tegami/${filename}: front matter must declare package bumps`)
		else {
			for (const name of Object.keys(metadata.packages)) {
				if (!publicVersions.has(name))
					errors.push(`.tegami/${filename}: bump target ${name} is not a public package`)
			}
		}
	} catch (error) {
		errors.push(`.tegami/${filename}: invalid YAML front matter: ${String(error)}`)
	}
}

const releaseDraft = await paper.draft()
for (const filename of pendingChangelogFiles) {
	if (
		filename.startsWith('release-') &&
		filename.endsWith('.md') &&
		!releaseDraft.getChangelogs().some((entry) => entry.filename === filename)
	) {
		errors.push(`.tegami/${filename} must be a valid pending Tegami changelog`)
	}
}
const releaseContext = await paper._internal.context()
const releaseGraph = releaseContext.graph
const plannedPackages = []
const plannedVersions = new Set()
for (const [id, draft] of releaseDraft.getPackageDrafts()) {
	const name = id.startsWith('npm:') ? id.slice('npm:'.length) : id
	const pkg = releaseGraph.get(id)
	if (!pkg || draft.bumpVersion(pkg) === pkg.version) continue
	plannedPackages.push(name)
	plannedVersions.add(draft.bumpVersion(pkg))
	if (!publicVersions.has(name)) errors.push(`Tegami planned non-public package ${name}`)
}
if (plannedVersions.size > 1)
	errors.push(`Tegami must plan one public version, got ${[...plannedVersions].join(', ')}`)

if (plannedPackages.length > 0) {
	for (const { manifest } of packagesRequiringInitialMajor(frameworkReleasePackages)) {
		if (
			!releaseDraft
				.getChangelogs()
				.some((entry) =>
					[manifest.name, `npm:${manifest.name}`, 'group:pluxel'].some(
						(name) => entry.packages.get(name)?.type === 'major',
					),
				)
		) {
			errors.push(
				`${manifest.name} must have its own major Tegami intent before its initial stable release`,
			)
		}
	}
}

for (const { packageRoot, manifestPath, directory, kind, manifest } of packageManifests) {
	const isPublic = isPublishablePackage({ kind, manifest })
	// The private root owns its aggregate typecheck in vite.config.ts.
	if (
		kind !== 'root' &&
		(typeof manifest.scripts?.typecheck !== 'string' || manifest.scripts.typecheck.length === 0)
	) {
		errors.push(`${relative(manifestPath)}: every workspace package must define a typecheck script`)
	}
	if (
		Object.values(manifest.scripts ?? {}).some((script) =>
			/(?:^|\s)node\s+--test(?:\s|$)/.test(script),
		)
	) {
		errors.push(`${relative(manifestPath)}: test scripts must use Vitest instead of node --test`)
	}
	for (const field of dependencyFields) {
		for (const [name, specifier] of Object.entries(manifest[field] ?? {})) {
			if (publishedDependencyFields.includes(field)) {
				const permitted = foundationDependencies.get(manifest.name)
				if (permitted && workspaceNames.has(name) && !permitted.has(name)) {
					errors.push(`${manifest.name} foundation boundary forbids published dependency ${name}`)
				}
			}
			const acceptedCatalogSpecifiers = catalogSpecifiers.get(name)
			if (specifier.startsWith('catalog:') && !acceptedCatalogSpecifiers?.has(specifier)) {
				errors.push(`${relative(manifestPath)}: ${field}.${name} is missing from ${specifier}`)
			}

			if (!isPublic || !publicVersions.has(name)) continue
			if (field === 'peerDependencies') {
				const publishedPeerRange = `^${publicVersions.get(name)}`
				if (specifier !== sourcePeerRange && specifier !== publishedPeerRange) {
					errors.push(
						`${manifest.name} peerDependencies.${name} must be ${sourcePeerRange} in source or ${publishedPeerRange} in a packed manifest, got ${specifier}`,
					)
				}
				if (manifest.devDependencies?.[name] !== 'workspace:*') {
					errors.push(
						`${manifest.name} must provide peer ${name} through devDependencies.${name}=workspace:* for repository development`,
					)
				}
				continue
			}
			if (field === 'devDependencies' && specifier === 'workspace:*') continue
			const syncVersion = manifest.name === '@pluxel/create' && name === '@pluxel/cli'
			const expectedSourceRange = syncVersion ? 'workspace:*' : 'workspace:^'
			const expectedPublishedRange = syncVersion
				? publicVersions.get(name)
				: `^${publicVersions.get(name)}`
			if (specifier === expectedSourceRange || specifier === expectedPublishedRange) continue
			errors.push(
				`${manifest.name} ${field}.${name} must be ${expectedSourceRange} in source or ${expectedPublishedRange} in a packed manifest, got ${specifier}`,
			)
		}
	}

	if (isPublic) {
		if (manifest.publishConfig?.access !== 'public') {
			errors.push(`${manifest.name} publishConfig.access must be public`)
		}
		if (!isSemver(manifest.version)) {
			errors.push(`${manifest.name} version must be valid semver, got ${manifest.version}`)
		}
		if (manifest.license !== expectedLicense) {
			errors.push(`${manifest.name} license must be ${expectedLicense}`)
		}
		if ((await readOptionalFile(resolve(packageRoot, 'LICENSE'))) !== rootLicense) {
			errors.push(`${manifest.name} must include an unmodified package-local LICENSE`)
		}
		const releaseRepository = isFrameworkReleasePackage({ kind, manifest })
			? repositoryUrl
			: officialPluginsRepository
		const releaseDirectory =
			releaseRepository === officialPluginsRepository
				? directory.slice('plugins/'.length)
				: directory
		if (manifest.repository?.url !== releaseRepository) {
			errors.push(`${manifest.name} repository.url must be ${releaseRepository}`)
		}
		if (manifest.repository?.directory !== releaseDirectory) {
			errors.push(`${manifest.name} repository.directory must be ${releaseDirectory}`)
		}
	}

	if (kind === 'plugin') {
		for (const field of ['dependencies', 'optionalDependencies']) {
			for (const name of Object.keys(manifest[field] ?? {})) {
				if (
					['@pluxel/core', '@pluxel/host', '@pluxel/services', '@pluxel/workbench'].includes(
						name,
					) ||
					packageManifests.some((pkg) => pkg.kind === 'plugin' && pkg.manifest.name === name)
				) {
					errors.push(
						`${relative(manifestPath)}: Plugin package ${field}.${name} must be a peer dependency to preserve host Plugin identity`,
					)
				}
			}
		}
		for (const [name, specifier] of Object.entries(manifest.peerDependencies ?? {})) {
			if (!name.startsWith('@pluxel/')) continue
			const provider = packageManifests.find((pkg) => pkg.manifest.name === name)
			if (isPublic && provider && !isPublishablePackage(provider)) continue
			if (specifier !== 'workspace:^') {
				errors.push(`${relative(manifestPath)}: peerDependencies.${name} must be workspace:^`)
			}
			if (manifest.devDependencies?.[name] !== 'workspace:*') {
				errors.push(`${relative(manifestPath)}: peer ${name} must have a workspace:* devDependency`)
			}
		}
	}
}

for (const { packageRoot, kind, manifest } of packageManifests) {
	if (kind !== 'package' && kind !== 'plugin' && kind !== 'project') continue
	const sourceRoot = resolve(packageRoot, 'src')
	if (!statSync(sourceRoot, { throwIfNoEntry: false })) continue
	const declaredDependencies =
		kind === 'project'
			? new Set(dependencyFields.flatMap((field) => Object.keys(manifest[field] ?? {})))
			: publishedDependencies.get(manifest.name)
	for (const entry of await readdir(sourceRoot, { recursive: true, withFileTypes: true })) {
		if (
			entry.isDirectory() ||
			!/\.[cm]?[jt]sx?$/.test(entry.name) ||
			/\.(?:test|spec|typecheck|type-probes)\.[cm]?[jt]sx?$/.test(entry.name)
		)
			continue
		const path = resolve(entry.parentPath, entry.name)
		const parsed = parseSync(path, await readFile(path, 'utf8'))
		if (parsed.errors.length > 0) {
			errors.push(
				`${relative(path)}: source scan failed: ${parsed.errors.map((error) => error.message).join('; ')}`,
			)
			continue
		}
		if (
			kind === 'package' &&
			!manifest.exports?.['./plugins'] &&
			declaresConcretePlugin(parsed.program)
		) {
			errors.push(
				`${relative(path)} declares a concrete @Plugin; expose companion Plugins through ./plugins or move the independently distributed Plugin to plugins/`,
			)
		}
		for (const specifier of sourceImports(parsed.program)) {
			checkServiceCompositionBoundary(manifest.name, path, specifier)
			const name = packageName(specifier)
			if (name === manifest.name || !workspaceNames.has(name)) continue
			// Core deliberately inlines the standalone kernel's JavaScript and declarations.
			if (manifest.name === '@pluxel/core' && name === '@pluxel/context') continue
			if (
				inlinedFrameworkEntries.get(manifest.name)?.has(specifier) &&
				manifest.devDependencies?.[name] === 'workspace:*'
			)
				continue
			if (declaredDependencies?.has(name)) continue
			errors.push(
				`${relative(path)} imports ${specifier} without a ${kind === 'project' ? 'workspace dependency' : 'published dependency'} declaration in ${relative(resolve(packageRoot, 'package.json'))}`,
			)
		}
	}
}

// Vite+ task discovery evaluates every workspace vite.config.ts before any compile task runs.
// Reject static runtime imports of built workspace packages (directly or via relative files such as ./tsdown.config).
const builtWorkspaceNames = new Set(
	repositoryPackages
		.filter(({ kind, manifest }) => kind !== 'root' && typeof manifest.scripts?.build === 'string')
		.map(({ manifest }) => manifest.name),
)
for (const { packageRoot } of repositoryPackages) {
	const viteConfigPath = resolve(packageRoot, 'vite.config.ts')
	if (!statSync(viteConfigPath, { throwIfNoEntry: false })?.isFile()) continue
	const seen = new Set()
	const stack = [[viteConfigPath, [relative(viteConfigPath)]]]
	while (stack.length > 0) {
		const [filePath, chain] = stack.pop()
		if (seen.has(filePath)) continue
		seen.add(filePath)
		const parsed = parseSync(filePath, await readFile(filePath, 'utf8'))
		if (parsed.errors.length > 0) {
			errors.push(
				`${relative(filePath)}: config scan failed: ${parsed.errors.map((error) => error.message).join('; ')}`,
			)
			continue
		}
		for (const specifier of staticRuntimeImports(parsed.program)) {
			if (specifier.startsWith('.')) {
				const target = resolveRelativeConfigModule(filePath, specifier)
				if (target) stack.push([target, [...chain, relative(target)]])
				continue
			}
			const name = packageName(specifier)
			if (!builtWorkspaceNames.has(name)) continue
			errors.push(
				`${chain.join(' -> ')} statically imports built workspace package ${specifier}; Vite+ loads all workspace vite.config.ts files before compile tasks run (keep pack configs out of vite.config.ts or lazy-load via dynamic import(import.meta.resolve(...)))`,
			)
		}
	}
}

if (errors.length > 0) {
	console.error(`Repository governance failed:\n- ${errors.join('\n- ')}`)
	process.exitCode = 1
} else {
	console.info(
		`Repository governance passed for ${packageManifests.length} package roots, ${publicPackages.length} public packages, ${plannedPackages.length} currently planned`,
	)
}

function isSemver(version) {
	return /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(
		String(version),
	)
}

function packageName(specifier) {
	return specifier
		.split('/')
		.slice(0, specifier.startsWith('@') ? 2 : 1)
		.join('/')
}

function checkServiceCompositionBoundary(consumerPackage, importer, specifier) {
	if (consumerPackage !== '@pluxel/services' && consumerPackage !== '@pluxel/workbench') return
	if (
		consumerPackage === '@pluxel/services' &&
		(serviceCompositionFiles.has(importer) ||
			importer.startsWith(resolve(root, 'packages/services/src/testing') + '/') ||
			['test.ts', 'internal-test.ts'].some(
				(file) => importer === resolve(root, 'packages/services/src', file),
			))
	)
		return
	const publicComposition = /^@pluxel\/services\/(?:preset|vite)$/.test(specifier)
	const target = specifier.startsWith('.')
		? resolve(dirname(importer), specifier).replace(/\.[cm]?[jt]sx?$/, '')
		: undefined
	const pluginRoot = resolve(root, 'packages/services/src/plugins')
	const importsPlugins =
		specifier === '@pluxel/services/plugins' ||
		target === pluginRoot ||
		target?.startsWith(pluginRoot + '/')
	const insidePlugins = importer === pluginRoot + '.ts' || importer.startsWith(pluginRoot + '/')
	if (importsPlugins && !insidePlugins) {
		errors.push(
			`${relative(importer)} imports optional service Plugins through ${specifier}; only application composition may select the /plugins entry`,
		)
	}
	const localComposition =
		target !== undefined &&
		[...serviceCompositionFiles].some((file) => file.slice(0, -3) === target)
	if (publicComposition || localComposition) {
		errors.push(
			`${relative(importer)} imports composition entry ${specifier}; service leaves and Workbench must consume service domain modules`,
		)
	}
}

function sourceImports(program) {
	const imports = new Set()
	function add({ source }) {
		if (typeof source?.value === 'string') imports.add(source.value)
	}
	new Visitor({
		ImportDeclaration: add,
		ExportNamedDeclaration: add,
		ExportAllDeclaration: add,
		ImportExpression: add,
		TSImportType: add,
	}).visit(program)
	return imports
}

function staticRuntimeImports(program) {
	const imports = new Set()
	function add(node) {
		if (node.importKind === 'type' || node.exportKind === 'type') return
		if (typeof node.source?.value === 'string') imports.add(node.source.value)
	}
	new Visitor({
		ImportDeclaration: add,
		ExportNamedDeclaration: add,
		ExportAllDeclaration: add,
	}).visit(program)
	return imports
}

function resolveRelativeConfigModule(importer, specifier) {
	const base = resolve(dirname(importer), specifier)
	const candidates = [
		base,
		`${base}.ts`,
		`${base}.mts`,
		`${base}.js`,
		`${base}.mjs`,
		resolve(base, 'index.ts'),
		resolve(base, 'index.mts'),
		resolve(base, 'index.js'),
		resolve(base, 'index.mjs'),
	]
	return candidates.find((candidate) => statSync(candidate, { throwIfNoEntry: false })?.isFile())
}

async function readOptionalFile(path) {
	try {
		return await readFile(path, 'utf8')
	} catch (error) {
		if (error?.code === 'ENOENT') return undefined
		throw error
	}
}

function relative(path) {
	return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path
}
