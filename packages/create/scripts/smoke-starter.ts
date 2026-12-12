import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { requestDocument } from './smoke-navigation.mjs'
import { parse } from 'yaml'
import {
	isPublishablePackage,
	publishPackageClosure,
	repositoryPackages,
} from '../../../scripts/repository-packages.mjs'

const repositoryRoot = resolve(import.meta.dirname, '../../..')
const repositoryManifest = JSON.parse(
	await readFile(resolve(repositoryRoot, 'package.json'), 'utf8'),
)
const temporaryRoot = await mkdtemp(join(tmpdir(), 'pluxel-create-smoke-'))
const tarballRoot = resolve(temporaryRoot, 'tarballs')
const installRoot = resolve(temporaryRoot, 'create-install')
const generatedRoot = resolve(temporaryRoot, 'starter')
const templateWorkspace = parse(
	await readFile(resolve(repositoryRoot, 'packages/create/template/pnpm-workspace.yaml'), 'utf8'),
)
const publishRoots = ['@pluxel/create', ...Object.keys(templateWorkspace.catalogs.pluxel)]

try {
	await mkdir(tarballRoot, { recursive: true })
	const publishPackages = publishPackageClosure(repositoryPackages, publishRoots)
	// Multi-package filters add package ordering, which cycles across the framework's dev links.
	for (const name of publishRoots) {
		await runVp(['run', '--concurrency-limit=2', `${name}#compile`], repositoryRoot)
	}

	const overrides: Record<string, string> = {}
	for (const item of publishPackages) {
		const tarball = resolve(tarballRoot, `${item.manifest.name.replaceAll(/[@/]/g, '-')}.tgz`)
		await runVpCapture(['pm', 'pack', '--out', tarball], item.packageRoot)
		overrides[item.manifest.name] = `file:${tarball}`
	}

	const createTarball = overrides['@pluxel/create']
	if (!createTarball) throw new Error('Local publish closure did not include @pluxel/create')
	await installPackedCreate(installRoot, createTarball)
	const createBin = resolve(
		installRoot,
		'node_modules/.bin',
		process.platform === 'win32' ? 'create-pluxel.cmd' : 'create-pluxel',
	)
	await runProcess(createBin, [generatedRoot, '--no-install'], installRoot)
	await assertGeneratedGitIgnore(generatedRoot)
	await verifyDocumentationLink(generatedRoot)
	await assertGeneratedFrameworkVersions(generatedRoot)
	await appendOverrides(resolve(generatedRoot, 'pnpm-workspace.yaml'), overrides)

	await runVp(['install', '--no-frozen-lockfile'], generatedRoot)
	await runVp(['exec', 'pluxel', 'workspace', 'setup'], generatedRoot)
	await verifyPackedToolchain(generatedRoot, overrides)
	await verifyCatalogExample(generatedRoot)
	await verifyWorkspaceRepairs(generatedRoot)
	await verifySourceInspection(generatedRoot)
	await runVp(['run', 'verify'], generatedRoot, { CI: '1' })
	await verifyDocumentedPaths(generatedRoot)
	await verifyModulesApplicationDistribution(generatedRoot)
	await verifyProductionViteApplication(generatedRoot)
	await verifyViteApplication(generatedRoot)
	await verifyDocumentedPluginExample(generatedRoot)
} finally {
	if (process.env.PLUXEL_KEEP_TEMPLATE_SMOKE) {
		console.info(`Create smoke workspace kept at ${temporaryRoot}`)
	} else {
		await rm(temporaryRoot, { recursive: true, force: true })
	}
}

async function verifyPackedToolchain(root: string, overrides: Record<string, string>) {
	const noRuntime = `
import { registerHooks } from 'node:module'
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (/^(@pluxel\\/(?:host|host-vite|services|test)|drizzle-kit|drizzle-orm|libpg-query)(?:$|\\/)/.test(specifier))
      throw new Error('Vite source compiler loaded ' + specifier)
    return next(specifier, context)
  }
})
try {
  const { pluxelVite } = await import('@pluxel/rolldown/vite')
  const { resolveConfig } = await import('vite')
  await resolveConfig({ configFile: false, plugins: [pluxelVite()] }, 'build')
} finally {
  hook.deregister()
}
`
	await runVp(['exec', 'node', '--input-type=module', '-e', noRuntime], join(root, 'host'))

	const destination = join(temporaryRoot, 'standalone')
	await runVp(
		['exec', 'pluxel', 'new', destination, '--name', '@example/orders', '--no-install'],
		root,
	)
	const plugin = join(destination, 'orders')
	await appendOverrides(join(plugin, 'pnpm-workspace.yaml'), overrides)
	await runVp(['install', '--no-frozen-lockfile', '--prefer-offline'], plugin)
	const entry = join(plugin, 'src/orders.ts')
	const source = await readFile(entry, 'utf8')
	const broken = source.replace(/^@Plugin\(\)\r?\n/m, '')
	assert.notEqual(broken, source)
	await writeFile(entry, broken)
	await mkdir(join(plugin, 'dist'), { recursive: true })
	const previousOutput = join(plugin, 'dist/previous.txt')
	await writeFile(previousOutput, 'previous build')

	const directPreset = `
import { pluginPackage } from '@pluxel/rolldown'
import { build } from 'vite-plus/pack'
import config from './tsdown.config.ts'
const { bundles } = await build({ ...config, plugins: [config.plugins, pluginPackage()], config: false })
for (const bundle of bundles) await bundle[Symbol.asyncDispose]()
`
	const directBuild = ['exec', 'node', '--input-type=module', '-e', directPreset]
	const missingMarker = /pluxel\/plugin-base-class-requires-plugin-registration/
	await assert.rejects(runVpCapture(['exec', 'pluxel', 'build'], plugin), missingMarker)
	await assert.rejects(runVpCapture(directBuild, plugin), missingMarker)
	assert.equal(await readFile(previousOutput, 'utf8'), 'previous build')
	await runVp(['exec', 'pluxel', 'lint', '--fix'], plugin)
	assert.match(await readFile(entry, 'utf8'), /^@Plugin\(\)/m)
	await runVp(['run', 'check'], plugin)
	await runVp(['exec', 'pluxel', 'build'], plugin)
	await runVp(directBuild, plugin)
	await access(join(plugin, 'dist/index.mjs'))
}

async function verifyCatalogExample(root: string): Promise<void> {
	const workspacePath = join(root, 'pnpm-workspace.yaml')
	const catalogs = parse(await readFile(workspacePath, 'utf8')).catalogs
	const http = join(root, 'plugins/http')
	const manifest = await readFile(join(root, 'package.json'), 'utf8')
	// An explicit range also exercises the template's grouping rule for this dependency.
	await runVp(
		[
			'exec',
			'pluxel',
			'pncat',
			'add',
			`valibot@${catalogs.validation.valibot}`,
			'--yes',
			'--no-install',
		],
		http,
	)
	assert.equal(
		JSON.parse(await readFile(join(http, 'package.json'), 'utf8')).dependencies.valibot,
		'catalog:validation',
	)
	assert.equal(await readFile(join(root, 'package.json'), 'utf8'), manifest)
	assert.deepEqual(parse(await readFile(workspacePath, 'utf8')).catalogs, catalogs)
	await runVp(['install', '--no-frozen-lockfile'], root)
}

async function verifyWorkspaceRepairs(root: string): Promise<void> {
	const path = join(root, 'plugins/http/package.json')
	const manifest = JSON.parse(await readFile(path, 'utf8'))
	const peer = manifest.peerDependencies['@example/todo-plugin']
	assert.equal(peer, '*')
	delete manifest.peerDependencies['@example/todo-plugin']
	manifest.dependencies['@example/todo-plugin'] = peer
	const broken = JSON.stringify(manifest, null, '\t') + '\n'
	await writeFile(path, broken)
	await assert.rejects(
		runVpCapture(['run', 'check'], root),
		/peerDependencies\.@example\/todo-plugin/,
	)
	assert.equal(await readFile(path, 'utf8'), broken)
	await runVp(['run', 'fix'], root)
	const repaired = JSON.parse(await readFile(path, 'utf8'))
	assert.equal(repaired.peerDependencies['@example/todo-plugin'], peer)
	assert.equal(repaired.dependencies['@example/todo-plugin'], undefined)
	assert.equal(repaired.peerDependencies['@pluxel/host'], undefined)
}

async function assertGeneratedFrameworkVersions(root: string): Promise<void> {
	const workspace = parse(await readFile(resolve(root, 'pnpm-workspace.yaml'), 'utf8'))
	const versions = new Map(
		repositoryPackages
			.filter(isPublishablePackage)
			.map(({ manifest }) => [manifest.name, `^${manifest.version}`]),
	)
	const ranges = Object.entries(workspace.catalogs?.pluxel ?? {})
	if (ranges.length === 0) throw new Error('Generated starter is missing its framework catalog')
	for (const [name, range] of ranges) {
		if (range !== versions.get(name))
			throw new Error(`Generated starter ${name}: expected ${versions.get(name)}, got ${range}`)
	}
}

async function installPackedCreate(root: string, tarball: string): Promise<void> {
	await mkdir(root, { recursive: true })
	await writeFile(
		resolve(root, 'package.json'),
		`${JSON.stringify({ name: 'create-pluxel-smoke', private: true, packageManager: repositoryManifest.packageManager, dependencies: { '@pluxel/create': tarball } }, null, 2)}\n`,
	)
	await writeFile(resolve(root, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
	await runVp(['install', '--no-frozen-lockfile'], root)
}

async function appendOverrides(path: string, overrides: Record<string, string>): Promise<void> {
	const source = await readFile(path, 'utf8')
	const lines = Object.entries(overrides)
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([name, specifier]) => `  '${name}': '${specifier}'`)
	const block = `${lines.join('\n')}\n`
	const marker = 'overrides:\n'
	await writeFile(
		path,
		source.includes(marker)
			? source.replace(marker, `${marker}${block}`)
			: `${source.trimEnd()}\n\n${marker}${block}`,
	)
}

async function assertGeneratedGitIgnore(root: string): Promise<void> {
	const contents = await readFile(resolve(root, '.gitignore'), 'utf8')
	if (!contents.includes('node_modules/') || !contents.includes('.pluxel/')) {
		throw new Error('Generated .gitignore is incomplete')
	}
}

async function verifyDocumentationLink(generated: string): Promise<void> {
	const readme = await readFile(resolve(generated, 'README.md'), 'utf8')
	if (!readme.includes('https://github.com/PluxelJS/pluxel/blob/main/docs/index.md')) {
		throw new Error('Created README does not link to canonical upstream documentation')
	}
	try {
		await readFile(resolve(generated, 'docs/pluxel/index.md'))
		throw new Error('Created workspace must not copy Pluxel documentation')
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
	}
}

async function verifyDocumentedPaths(root: string): Promise<void> {
	const readme = await readFile(join(root, 'README.md'), 'utf8')
	for (const [, target] of readme.matchAll(/\]\(\.\/([^#)\s]+)/g)) {
		await access(join(root, target))
	}
	// These guides name files in the generated application, including production output.
	for (const guide of ['getting-started/index.md', 'development/starter-monorepo.md']) {
		const markdown = await readFile(join(root, 'docs/pluxel', guide), 'utf8')
		for (const [, target] of markdown.matchAll(
			/`((?:host|plugins|packages)\/[\w./-]+\.[cm]?[jt]sx?)`/g,
		)) {
			await access(join(root, target))
		}
	}
}

async function verifyDocumentedPluginExample(root: string): Promise<void> {
	const guide = await readFile(join(root, 'docs/pluxel/development/plugin-package.md'), 'utf8')
	const section = guide.split('## 声明插件与依赖')[1]?.split('\n## ')[0]
	const source = section?.match(/^```ts no-twoslash\r?\n([\s\S]*?)\r?\n```/m)?.[1]
	const peers = section?.match(/^```json\r?\n([\s\S]*?)\r?\n```/m)?.[1]
	assert.ok(
		source && peers,
		'The plugin authoring guide must include its source and peer declarations',
	)
	// Resolve the same Todo and Audit packages installed by the generated application.
	const example = join(root, 'host/guide-example')
	await mkdir(example)
	await writeFile(join(example, 'index.ts'), source + '\n')
	await writeFile(
		join(example, 'package.json'),
		JSON.stringify({
			name: '@example/summary-plugin',
			type: 'module',
			exports: { '.': { '@pluxel/hmr': './index.ts', default: './dist/index.mjs' } },
			...JSON.parse(peers),
		}),
	)
	await writeFile(
		join(example, 'tsconfig.json'),
		JSON.stringify({
			extends: '../../tsconfig.base.json',
			files: ['index.ts'],
		}),
	)
	await runVp(['exec', 'pluxel', 'lint', '--root', example], root)
	await runVp(['exec', 'tsc', '--project', join(example, 'tsconfig.json')], root)
}

async function verifyModulesApplicationDistribution(root: string): Promise<void> {
	const dist = resolve(root, 'host/dist')
	await runVp(['exec', 'pluxel', 'distribution', 'inspect', dist], root)
	const deployment = JSON.parse(
		await readFile(resolve(dist, 'pluxel-deployment.json'), 'utf8'),
	) as {
		kind?: string
		capabilities?: { workbench?: { included?: boolean } }
	}
	if (
		deployment.kind !== 'pluxel-modules-application' ||
		deployment.capabilities?.workbench?.included !== true
	) {
		throw new Error('Created application deployment manifest is incomplete')
	}
	await Promise.all([
		readFile(resolve(dist, 'workbench/public/.vite/manifest.json')),
		readFile(resolve(dist, 'public/index.html')),
	])
	const environmentExample = await readFile(resolve(dist, '.env.example'), 'utf8')
	if (
		!environmentExample.includes('# PLUXEL_DATA_ROOT=') ||
		!environmentExample.includes('# PLUXEL_WORKBENCH=')
	) {
		throw new Error(`Created application .env.example is incomplete: ${environmentExample}`)
	}

	const entry = pathToFileURL(resolve(root, 'host/start.mjs')).href
	const port = await reservePort()
	const smoke = [
		"import { registerHooks } from 'node:module'",
		`import { requestDocument } from ${JSON.stringify(new URL('./smoke-navigation.mjs', import.meta.url).href)}`,
		'registerHooks({ resolve(id, context, next) { if (/^(?:vite|vite-plus|@pluxel\\/host-vite|@pluxel\\/rolldown|rolldown|oxc-parser|oxc-resolver|tsdown|tsx|typescript|chokidar)(?:$|\\/)/.test(id)) throw new Error(`Native loaded execution tools: ${id}`); return next(id, context) } })',
		'const app = await import(process.argv[1])',
		'try {',
		'\tconst origin = `http://127.0.0.1:${process.env.PLUXEL_HOST_PORT}`',
		'\tconst initial = await fetch(`${origin}/api/example/todos`)',
		'\tconst initialTodos = await initial.json()',
		"\tif (!initial.ok || initialTodos.items[0]?.title !== 'Trace a Todo from React to a Plugin' || initialTodos.maxItems !== 2) throw new Error(`Modules Todo route or deployment config failed: ${initial.status}`)",
		"\tconst created = await fetch(`${origin}/api/example/todos`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Smoke the compiled route' }) })",
		'\tif (created.status !== 201 || (await created.json()).items.length !== 2) throw new Error(`Modules Todo mutation returned ${created.status}`)',
		"\tconst page = await fetch(`${origin}/nested/page`, { headers: { accept: 'text/html' } })",
		'\tif (!page.ok || !(await page.text()).includes(\'<div id="root"></div>\')) throw new Error(`Modules SPA fallback returned ${page.status}`)',
		'\tconst workbench = await requestDocument(`${origin}/__pluxel/workbench/plugins`)',
		'\tconst workbenchHtml = workbench.text',
		'\tif (workbench.status !== 200 || !workbenchHtml.includes(\'content="/__pluxel/workbench"\')) throw new Error(`Modules Workbench navigation returned ${workbench.status}: ${workbenchHtml.slice(0, 240)}`)',
		'\tconst shellEntry = workbenchHtml.match(/<script[^>]* type="module"[^>]* src="([^"]+)"/)?.[1]',
		"\tif (!shellEntry?.startsWith('/__pluxel/workbench/assets/')) throw new Error(`Modules Workbench asset escaped the reserved namespace: ${shellEntry}`)",
		'\tconst shellAsset = await fetch(new URL(shellEntry, origin))',
		'\tconst shellSource = await shellAsset.text()',
		'\tif (!shellAsset.ok || !shellAsset.headers.get("content-type")?.includes("javascript") || shellSource.length === 0) throw new Error(`Modules Workbench asset returned ${shellAsset.status}`)',
		'} finally {',
		'\tawait app.stop()',
		'}',
	].join('\n')
	await runProcess(process.execPath, ['--input-type=module', '--eval', smoke, entry], root, {
		PLUXEL_HOST_BIND: '127.0.0.1',
		PLUXEL_HOST_PORT: String(port),
		EXAMPLE_TODO_MAX_ITEMS: '2',
	})
}

async function verifyProductionViteApplication(root: string): Promise<void> {
	const port = await reservePort()
	const entry = pathToFileURL(resolve(root, 'host/start-vite.mjs')).href
	const smoke = [
		`import { requestDocument } from ${JSON.stringify(new URL('./smoke-navigation.mjs', import.meta.url).href)}`,
		'await import(process.argv[1])',
		'const origin = `http://127.0.0.1:${process.env.PLUXEL_HOST_PORT}`',
		'try {',
		'\tconst todos = await fetch(`${origin}/api/example/todos`)',
		"\tif (!todos.ok || (await todos.json()).items[0]?.title !== 'Trace a Todo from React to a Plugin') throw new Error('Production Vite Todo route failed')",
		"\tconst page = await fetch(`${origin}/nested/page`, { headers: { accept: 'text/html' } })",
		"\tif (!page.ok || !(await page.text()).includes('<div id=\"root\"></div>')) throw new Error('Production Vite compiled SPA failed')",
		'\tconst workbench = await requestDocument(`${origin}/__pluxel/workbench/`)',
		'\tconst html = workbench.text',
		'\tconst script = html.match(/<script[^>]* type="module"[^>]* src="([^"]+)"/)?.[1]',
		'\tconst asset = script ? await fetch(new URL(script, origin)) : undefined',
		'\tif (workbench.status !== 200 || !html.includes(\'content="/__pluxel/workbench"\') || !script?.startsWith("/__pluxel/workbench/assets/") || !asset?.ok || !asset.headers.get("content-type")?.includes("javascript") || !(await asset.text()).length) throw new Error(`Production Vite compiled Workbench failed: HTML ${workbench.status}, script ${script ?? "<missing>"}, asset ${asset?.status ?? "<missing>"}; ${html.slice(0, 240)}`)',
		"\tfor (const path of ['/@vite/client', '/@fs/etc/passwd', '/__pluxel/dev-console']) if ((await fetch(origin + path, { headers: { accept: 'text/html' } })).status !== 404) throw new Error(`Production exposed ${path}`)",
		'} finally {',
		"\tprocess.kill(process.pid, 'SIGTERM')",
		'}',
	].join('\n')
	await runProcess(process.execPath, ['--input-type=module', '--eval', smoke, entry], root, {
		NODE_ENV: 'production',
		PLUXEL_HOST_PORT: String(port),
		PLUXEL_DATA_ROOT: resolve(root, 'production-vite-data'),
	})
}

async function verifyViteApplication(root: string): Promise<void> {
	const consoleRoot = resolve(root, 'host/web')
	const statusFile = resolve(consoleRoot, 'dev/smoke-status.ts')
	await writeFile(
		statusFile,
		[
			"import type { Script } from '@pluxel/agent-sdk/host'",
			"import { AuditPlugin } from '@example/audit-plugin'",
			"import { HttpPlugin } from '@example/http-plugin'",
			"import { TodoPlugin } from '@example/todo-plugin'",
			"import { VaultAdminPlugin } from '@pluxel/services/plugins'",
			'export default (async (sdk) => {',
			'  const running: boolean[] = []',
			'  for (const plugin of [AuditPlugin, TodoPlugin, HttpPlugin, VaultAdminPlugin]) {',
			'    const status = await sdk.plugin(plugin.nodeAddress()).status()',
			"    running.push(status?.lifecycleState === 'running')",
			'  }',
			'  const vault = await sdk.plugin(VaultAdminPlugin.nodeAddress()).status()',
			'  return { running, vaultArtifact: vault?.execution.artifact.kind }',
			'}) satisfies Script',
		].join('\n'),
	)
	const port = await reservePort()
	const vite = startVite(root, port)
	try {
		const initial = await Promise.race([
			waitForResponse(`http://127.0.0.1:${port}/api/example/todos`, 30_000),
			vite.exit.then(({ code, signal }) => {
				throw new Error(`Vite host exited before it was ready (${signal ?? code})`)
			}),
		])
		const initialSnapshot = (await initial.json()) as {
			items?: Array<{ title?: string }>
			auditEnabled?: boolean
		}
		if (
			initialSnapshot.items?.[0]?.title !== 'Trace a Todo from React to a Plugin' ||
			initialSnapshot.auditEnabled !== true
		) {
			throw new Error('Vite host returned an unexpected Todo snapshot')
		}

		const created = await fetch(`http://127.0.0.1:${port}/api/example/todos`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ title: 'One origin serves both sides' }),
		})
		const createdSnapshot = (await created.json()) as { items?: unknown[] }
		if (created.status !== 201 || createdSnapshot.items?.length !== 2) {
			throw new Error(`Vite Todo mutation returned ${created.status}`)
		}

		await verifyViteBrowserGraph(`http://127.0.0.1:${port}`)
		const page = await fetch(`http://127.0.0.1:${port}/nested/page`, {
			headers: { accept: 'text/html' },
		})
		const pageSource = await page.text()
		if (!page.ok || !pageSource.includes('<div id="root"></div>')) {
			throw new Error(`Unified Vite page returned ${page.status}`)
		}
		await verifyWorkbenchNavigation(`http://127.0.0.1:${port}`)
		const discovered = JSON.parse(
			await runVpCapture(
				['exec', 'pluxel', 'agent', 'show-dev-status', '--profile', 'local', '--root', consoleRoot],
				root,
			),
		)
		if (!discovered.ok || discovered.value.instances?.length !== 1) {
			throw new Error(`Expected one starter development console: ${JSON.stringify(discovered)}`)
		}
		const status = JSON.parse(
			await runVpCapture(
				[
					'exec',
					'pluxel',
					'agent',
					'run-script',
					statusFile,
					'--profile',
					'local',
					'--root',
					consoleRoot,
					'--instance',
					discovered.value.instances[0].instanceId,
				],
				root,
			),
		)
		if (
			!status.ok ||
			status.value.run.state !== 'succeeded' ||
			status.value.run.value.running.length !== 4 ||
			status.value.run.value.vaultArtifact !== 'built-module' ||
			status.value.run.value.running.some((running: boolean) => !running)
		) {
			throw new Error(`Starter Plugin admission failed: ${JSON.stringify(status)}`)
		}
	} finally {
		await stopVite(vite)
	}
}

async function verifySourceInspection(root: string): Promise<void> {
	const report = JSON.parse(await runProcessCapture(process.execPath, ['dev/inspect.mjs'], root))
	assert.equal(report.root, await realpath(root))
	assert.deepEqual(report.source, {
		content: 'current-disk',
		environment: 'query-process',
		runtimeMatch: 'unverified',
	})
	assert.equal(report.data.summary.exportName, 'TodoPlugin')
	const todoSource = resolve(root, 'plugins/todo/src/index.ts')
	await assertSourceStart(
		report.data.summary.declaration,
		todoSource,
		'class TodoPlugin extends BasePlugin',
	)
	const { config, parts, inputs, checks } = report.data.sections
	for (const section of [config, parts, inputs, checks])
		assert.equal(section.status, 'complete', JSON.stringify(section))
	assert.equal(config.value.declarations.length, 1)
	const schema = config.value.declarations[0].schema
	assert.equal(schema.symbol, 'TodoConfig')
	await assertSourceStart(schema.declaration, todoSource, 'v.object({')
	assert.deepEqual(parts.value.occurrences, [])
	const applicationSource = resolve(root, 'host/src/app.ts')
	assert.equal(inputs.value.application.root, await realpath(resolve(root, 'host')))
	assert.equal(inputs.value.application.entry, await realpath(applicationSource))
	await assertSourceStart(inputs.value.config, applicationSource, '{\n\t\t\t\t\tmaxItems:')
	assert.deepEqual(checks.value.scripts.map((script: { name: string }) => script.name).sort(), [
		'build',
		'test',
		'typecheck',
	])
}

async function assertSourceStart(
	location: { file: string; start: { line: number; column: number } },
	file: string,
	marker: string,
): Promise<void> {
	assert.equal(location.file, await realpath(file))
	const source = await readFile(file, 'utf8')
	const offset = source.indexOf(marker)
	assert.notEqual(offset, -1, `Expected source declaration ${marker} in ${file}`)
	const lines = source.slice(0, offset).split('\n')
	assert.deepEqual(location.start, {
		line: lines.length,
		column: lines.at(-1)!.length + 1,
	})
}

async function verifyViteBrowserGraph(origin: string): Promise<void> {
	const refreshRuntime = await waitForResponse(`${origin}/@react-refresh`, 30_000)
	if (!refreshRuntime.headers.get('content-type')?.includes('javascript')) {
		throw new Error('Vite React refresh runtime is not served as JavaScript')
	}
	const entry = await waitForResponse(`${origin}/src/client/main.tsx`, 30_000)
	const source = await entry.text()
	const imports = [...source.matchAll(/\b(?:from|import)\s+["'](\/[^"']+)["']/g)].map(
		(match) => match[1]!,
	)
	if (imports.length < 2) throw new Error('Vite browser entry did not expose its React imports')
	await Promise.all(
		imports.map((specifier) => waitForResponse(new URL(specifier, origin).href, 30_000)),
	)
}

async function verifyWorkbenchNavigation(origin: string): Promise<void> {
	const response = await waitForDocumentResponse(`${origin}/__pluxel/workbench/plugins`, 30_000)
	const source = response.text
	if (!source.includes('content="/__pluxel/workbench"')) {
		throw new Error('Workbench navigation did not preserve its configured router base path')
	}
	const entry = source.match(/<script[^>]* type="module"[^>]* src="([^"]+)"/)?.[1]
	if (!entry) throw new Error('Workbench navigation did not expose a browser entry')
	const browserEntry = await waitForResponse(new URL(entry, origin).href, 30_000)
	const browserSource = await browserEntry.text()
	if (
		!browserEntry.headers.get('content-type')?.includes('javascript') ||
		browserSource.length === 0
	) {
		throw new Error(`Workbench browser entry is not JavaScript: ${entry}`)
	}
}

async function waitForDocumentResponse(
	url: string,
	timeoutMs: number,
): Promise<{ status: number; text: string }> {
	const deadline = Date.now() + timeoutMs
	let lastError: unknown
	while (Date.now() < deadline) {
		try {
			const response = await requestDocument(url)
			if (response.status >= 200 && response.status < 300) return response
			lastError = new Error(`HTTP ${response.status}`)
		} catch (error) {
			lastError = error
		}
		await new Promise((accept) => setTimeout(accept, 250))
	}
	throw new Error(`Timed out waiting for document ${url}: ${String(lastError)}`)
}

function startVite(root: string, port: number) {
	const hostRoot = resolve(root, 'host')
	const require = createRequire(resolve(hostRoot, 'package.json'))
	const viteBin = resolve(dirname(require.resolve('vite')), 'cli.js')
	// Match the bundled CLI layout verified for Vite+ 1.2.0 (its own CLI resolves this path).
	// Own the actual server PID so cleanup cannot stop at a launcher process.
	const child = spawn(
		process.execPath,
		[
			viteBin,
			'--config',
			'vite.config.ts',
			'--host',
			'127.0.0.1',
			'--port',
			String(port),
			'--strictPort',
		],
		{
			cwd: hostRoot,
			stdio: 'inherit',
			env: { ...process.env, PLUXEL_DEV_PROFILE: 'local', PLUXEL_DEV_PROJECT: root },
		},
	)
	const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
		(accept, reject) => {
			child.once('error', reject)
			child.once('exit', (code, signal) => accept({ code, signal }))
		},
	)
	return { child, exit }
}

async function stopVite(vite: ReturnType<typeof startVite> | undefined): Promise<void> {
	if (!vite) return
	if (vite.child.exitCode === null && vite.child.signalCode === null) vite.child.kill('SIGTERM')
	await vite.exit
}

async function reservePort(): Promise<number> {
	return await new Promise((accept, reject) => {
		const server = createServer()
		server.once('error', reject)
		server.listen(0, '127.0.0.1', () => {
			const address = server.address()
			if (!address || typeof address === 'string') {
				server.close()
				reject(new Error('Could not reserve a smoke-test port'))
				return
			}
			server.close((error) => {
				if (error) {
					reject(error)
					return
				}
				accept(address.port)
			})
		})
	})
}

async function waitForResponse(url: string, timeoutMs: number): Promise<Response> {
	const deadline = Date.now() + timeoutMs
	let lastError: unknown
	while (Date.now() < deadline) {
		try {
			const response = await fetch(url)
			if (response.ok) return response
			lastError = new Error(`HTTP ${response.status}`)
		} catch (error) {
			lastError = error
		}
		await new Promise((accept) => setTimeout(accept, 250))
	}
	throw new Error(`Timed out waiting for ${url}: ${String(lastError)}`)
}

async function runVp(
	args: string[],
	cwd: string,
	environment: Record<string, string> = {},
): Promise<void> {
	await runProcess('vp', args, cwd, environment)
}

async function runVpCapture(args: string[], cwd: string): Promise<string> {
	return runProcessCapture('vp', args, cwd)
}

async function runProcessCapture(command: string, args: string[], cwd: string): Promise<string> {
	return await new Promise((accept, reject) => {
		const child = spawn(command, args, {
			cwd,
			stdio: ['ignore', 'pipe', 'pipe'],
			env: process.env,
		})
		let stdout = ''
		let stderr = ''
		child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
		child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
		child.once('error', reject)
		child.once('exit', (code, signal) => {
			if (code === 0) accept(stdout)
			else
				reject(
					new Error(
						`${command} ${args.join(' ')} failed (${signal ?? code}):\nstdout:\n${stdout}\nstderr:\n${stderr}`,
					),
				)
		})
	})
}

async function runProcess(
	command: string,
	args: string[],
	cwd: string,
	environment: Record<string, string> = {},
): Promise<void> {
	await new Promise<void>((accept, reject) => {
		const child = spawn(command, args, {
			cwd,
			stdio: ['ignore', 'inherit', 'inherit'],
			env: { ...process.env, ...environment },
		})
		child.once('error', reject)
		child.once('exit', (code, signal) => {
			if (code === 0) accept()
			else reject(new Error(`${command} ${args.join(' ')} failed (${signal ?? code})`))
		})
	})
}
