import { execFile } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import {
	chmod,
	mkdtemp,
	mkdir,
	readFile,
	readdir,
	rename,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { build as pack } from 'vite-plus/pack'
import { expect, it } from 'vitest'
import { pluxelApplication } from '../src/index'
import { createPluginBuildPipeline } from '../src/tsdown/pipeline'
import {
	createDistributionStatement,
	createDistributionDssePreAuthenticationEncoding,
	createDistributionDsseEnvelope,
	serializeDistributionDsseEnvelope,
	fingerprintDistributionKey,
	verifyDistribution,
	DISTRIBUTION_DSSE_PAYLOAD_TYPE,
	DISTRIBUTION_ENVELOPE_FILE,
	createDistributionManifest,
} from '../src/distribution'
import { linkPublishedWorkspacePackages } from './_helpers/published-workspace'

const toolchainRequire = createRequire(import.meta.url)
const reactExportNames = Object.keys(toolchainRequire('react')).filter((name) => name !== 'default')

const { version: hostVersion } = JSON.parse(
	await readFile(new URL('../../host/package.json', import.meta.url), 'utf8'),
) as { version: string }
const hostRange = `^${hostVersion}`

async function setOutputPermissions(directory: string, writable: boolean): Promise<void> {
	await chmod(directory, writable ? 0o755 : 0o555)
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = resolve(directory, entry.name)
		if (entry.isDirectory()) await setOutputPermissions(path, writable)
		else if (entry.isFile()) await chmod(path, writable ? 0o644 : 0o444)
		else throw new TypeError(`unexpected output file: ${path}`)
	}
}

async function runPack(options: Parameters<typeof pack>[0]): Promise<void> {
	const { bundles } = await pack({
		report: false,
		logLevel: 'silent',
		...options,
		config: false,
	})
	await Promise.all(bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
}

async function writeStubPackage(
	root: string,
	name: string,
	version: string,
	exports: readonly string[],
	files: Record<string, string> = {},
): Promise<void> {
	const dir = resolve(root, 'node_modules', name)
	await mkdir(dir, { recursive: true })
	await writeFile(
		resolve(dir, 'package.json'),
		JSON.stringify({
			name,
			version,
			type: 'module',
			exports: {
				...Object.fromEntries(
					exports.map((subpath) => [subpath, subpath === '.' ? './index.js' : `${subpath}.js`]),
				),
				'./package.json': './package.json',
			},
		}),
	)
	for (const subpath of exports) {
		const file = resolve(dir, subpath === '.' ? 'index.js' : `${subpath.slice(2)}.js`)
		await mkdir(dirname(file), { recursive: true })
		await writeFile(file, 'export {}\n')
	}
	for (const [rel, content] of Object.entries(files)) {
		const file = resolve(dir, rel)
		await mkdir(dirname(file), { recursive: true })
		await writeFile(file, content)
	}
}

it('records verified Workbench transport in modules deployments and omits it from headless output', async () => {
	const root = await mkdtemp(resolve(tmpdir(), 'pluxel-modules-workbench-peer-'))
	try {
		await linkPublishedWorkspacePackages(root, ['core', 'host'])
		await symlink(
			fileURLToPath(new URL('../../host/node_modules/capnweb', import.meta.url)),
			resolve(root, 'node_modules/capnweb'),
			'dir',
		)
		// Lightweight self-contained Workbench & frontend stubs avoid copying 19 MB dist/public
		// and keep this test independent of @pluxel/workbench#compile.
		await Promise.all([
			writeStubPackage(root, 'react', '19.3.1', ['.', './jsx-runtime', './jsx-dev-runtime'], {
				'index.js': reactExportNames.map((name) => `export const ${name} = '${name}'`).join('\n'),
				'index.d.ts': reactExportNames
					.map((name) => `export declare const ${name}: string`)
					.join('\n'),
				'jsx-runtime.js':
					'export const jsx = () => null; export const jsxs = () => null; export const Fragment = Symbol()\n',
				'jsx-runtime.d.ts':
					'export declare const jsx: any; export declare const jsxs: any; export declare const Fragment: any\n',
			}),
			writeStubPackage(root, 'react-dom', '19.3.1', ['.', './client']),
			writeStubPackage(root, '@mantine/core', '9.7.4', ['.']),
			writeStubPackage(root, '@mantine/hooks', '9.7.4', ['.']),
			writeStubPackage(
				root,
				'@pluxel/workbench',
				'0.1.0',
				['.', './client', './react', './mantine', './internal/react'],
				{
					'index.js': `
export class Workbench { static access = 'owner' }
export const workbench = Object.freeze({
 view: (value) => value,
 stateView: (value) => value,
 define: ({ entries }) => Object.freeze(entries),
})
`,
					'index.d.ts': `
export declare class Workbench {
 static readonly access: 'owner'
 publish<Definition>(definition: Definition, bindings?: unknown): unknown
}
export declare const workbench: {
 view<Api = unknown>(value: Record<string, unknown>): unknown
 stateView<State = unknown, Api = never>(value: Record<string, unknown>): unknown
 define<const Entries extends Record<string, unknown>>(input: { owner: unknown; moduleUrl: string | URL; entries: Entries }): Readonly<Entries>
}
`,
					'internal/react.js':
						'export function createWorkbenchBridge(identity, Renderer) { return Object.freeze({ identity, Renderer }) }\n',
					'internal/react.d.ts':
						'export declare function createWorkbenchBridge(identity: unknown, Renderer: unknown): unknown\n',
					'dist/public/index.html': '<!doctype html><title>workbench-stub</title>\n',
				},
			),
		])
		const { version: capnwebVersion } = JSON.parse(
			await readFile(resolve(root, 'node_modules/capnweb/package.json'), 'utf8'),
		) as { version: string }
		const manifest = {
			name: '@fixture/modules-workbench-peer',
			type: 'module',
			exports: { '.': './src/owner.ts' },
			dependencies: { capnweb: 'catalog:transport' },
			peerDependencies: { capnweb: capnwebVersion },
			devDependencies: { capnweb: capnwebVersion },
		}
		await writeFile(resolve(root, 'package.json'), JSON.stringify(manifest))
		await writeFile(
			resolve(root, 'pnpm-workspace.yaml'),
			`catalogs:\n  transport:\n    capnweb: ${capnwebVersion}\n`,
		)
		await writeFile(
			resolve(root, 'tsconfig.json'),
			JSON.stringify({
				compilerOptions: {
					strict: true,
					target: 'ES2024',
					module: 'ESNext',
					moduleResolution: 'Bundler',
					jsx: 'react-jsx',
					lib: ['ES2024', 'DOM', 'DOM.Iterable', 'ESNext.Disposable'],
					skipLibCheck: true,
					experimentalDecorators: true,
				},
				include: ['src', '.pluxel/workbench-generated'],
			}),
		)
		await mkdir(resolve(root, 'src'))
		await writeFile(
			resolve(root, 'src/panel.tsx'),
			'export default function Panel(): null { return null }\n',
		)
		await writeFile(
			resolve(root, 'src/owner.ts'),
			`import { definePluginRef, defineServiceRef, BasePlugin, Plugin } from '@pluxel/core'
import { workbench } from '@pluxel/workbench'
import { RpcTarget } from 'capnweb'
import type { Workbench } from '@pluxel/workbench'
const WorkbenchRef = defineServiceRef<Workbench>()
const OwnerRef = definePluginRef<Owner>()
export const OwnerWorkbench = workbench.define({
 owner: OwnerRef,
 moduleUrl: import.meta.url,
 entries: {
  panel: workbench.view({ renderer: './panel.tsx', placement: { kind: 'tab', label: 'Peer' } }),
 },
})
@Plugin()
export class Owner extends BasePlugin {
 init() { this.ctx.service(WorkbenchRef)?.publish(OwnerWorkbench, { panel: () => new RpcTarget() }) }
}`,
		)
		await writeFile(
			resolve(root, 'src/app.ts'),
			`import { plugin, defineHostApplication } from '@pluxel/host'; import { Owner } from './owner'; export default defineHostApplication(() => ({ plugins: [plugin(Owner)] }))`,
		)
		const buildVariant = (variant: 'workbench' | 'headless') =>
			runPack({
				cwd: root,
				entry: 'src/app.ts',
				minify: false,
				plugins: [pluxelApplication({ delivery: 'modules', variant })],
			})
		await buildVariant('workbench')
		const deployed = JSON.parse(await readFile(resolve(root, 'dist/package.json'), 'utf8'))
		expect(deployed.pluxel.workbenchCapnweb).toBe(capnwebVersion)
		expect(deployed.dependencies.capnweb).toBe(capnwebVersion)
		expect(deployed.devDependencies).toBeUndefined()
		expect(JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))).toEqual(manifest)

		await writeFile(
			resolve(root, 'package.json'),
			JSON.stringify({ ...manifest, devDependencies: {}, pluxel: { workbenchCapnweb: 'stale' } }),
		)
		await buildVariant('headless')
		const headless = JSON.parse(await readFile(resolve(root, 'dist/package.json'), 'utf8'))
		expect(headless.pluxel.workbenchCapnweb).toBeUndefined()

		await writeFile(
			resolve(root, 'src/owner.ts'),
			`import { BasePlugin, Plugin } from '@pluxel/core'; @Plugin() export class Owner extends BasePlugin {}`,
		)
		await buildVariant('workbench')
		const withoutTargets = JSON.parse(await readFile(resolve(root, 'dist/package.json'), 'utf8'))
		expect(withoutTargets.pluxel.workbenchCapnweb).toBeUndefined()
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 90_000)

it('preserves public/private identities, package-owned and local workers via servicesPreset, signed relocation, and production Vite', async () => {
	const root = await mkdtemp(resolve(tmpdir(), 'pluxel-modules-contract-'))
	const owner = resolve(root, 'worker-owner')
	const application = resolve(root, 'application')
	const deployed = resolve(root, 'relocated')
	try {
		await linkPublishedWorkspacePackages(root, [
			'core',
			'host',
			'host-vite',
			'services',
			'commands',
		])
		await Promise.all([
			mkdir(resolve(owner, 'src'), { recursive: true }),
			mkdir(resolve(application, 'src'), { recursive: true }),
		])
		await symlink(owner, resolve(root, 'node_modules/fixture-worker-owner'), 'dir')
		await writeFile(
			resolve(owner, 'package.json'),
			JSON.stringify({
				name: 'fixture-worker-owner',
				version: '1.0.0',
				type: 'module',
				exports: { '.': { '@pluxel/hmr': './src/external.ts', default: './dist/index.mjs' } },
				peerDependencies: { '@pluxel/core': hostRange, '@pluxel/services': hostRange },
				pluxel: { artifactRoot: 'dist', nodeArtifacts: true },
			}),
		)
		await writeFile(
			resolve(owner, 'src/external-task.ts'),
			'export default (value: number) => ({ value: value * 2, url: import.meta.url })',
		)
		await writeFile(
			resolve(owner, 'src/external.ts'),
			`import { BasePlugin, Plugin } from '@pluxel/core'
import { Workers, defineWorkerTask } from '@pluxel/services/workers'
const task = defineWorkerTask<number, { value: number; url: string }>({ moduleUrl: import.meta.url, entry: './external-task.ts' })
@Plugin()
export class External extends BasePlugin {
 async init() {
  const result = await this.ctx.service(Workers).run(task, 21)
  process.stdout.write('WORKER_RESULT ' + JSON.stringify({ owner: 'external', ...result }) + '\\n')
 }
}
`,
		)
		await writeFile(
			resolve(application, 'package.json'),
			JSON.stringify({
				name: '@fixture/modules',
				dependencies: {
					'@pluxel/core': hostRange,
					'@pluxel/host': hostRange,
					'@pluxel/services': hostRange,
					'fixture-worker-owner': '1.0.0',
				},
				version: '1.0.0',
				type: 'module',
				exports: {
					'.': { '@pluxel/hmr': './src/public.ts', default: './dist/index.mjs' },
					'./feature': './src/feature.ts',
					'./__proto__': './src/prototype.ts',
				},
			}),
		)
		const pluginSource = (name: string) =>
			`import {BasePlugin,Plugin} from '@pluxel/core'; @Plugin() export class ${name} extends BasePlugin {}`
		await Promise.all([
			writeFile(resolve(application, 'src/public.ts'), pluginSource('Public')),
			writeFile(resolve(application, 'src/feature.ts'), pluginSource('Feature')),
			writeFile(
				resolve(application, 'src/prototype.ts'),
				`export const value='Prototype public module'`,
			),
			writeFile(
				resolve(application, 'src/task.ts'),
				'export default (value: number) => ({ value: value * 2, url: import.meta.url })',
			),
			writeFile(
				resolve(application, 'src/private.ts'),
				`import { BasePlugin, Plugin } from '@pluxel/core'
import { Workers, defineWorkerTask } from '@pluxel/services/workers'
const task = defineWorkerTask<number, { value: number; url: string }>({ moduleUrl: import.meta.url, entry: './task.ts' })
@Plugin()
export class Private extends BasePlugin {
 async init() {
  const result = await this.ctx.service(Workers).run(task, 21)
  if (result.value !== 42) throw new Error('ARTIFACT_NOT_RELOCATED')
  process.stdout.write('WORKER_RESULT ' + JSON.stringify({ owner: 'local', ...result }) + '\\n')
 }
}
`,
			),
			writeFile(
				resolve(application, 'src/app.ts'),
				`import { plugin, defineHostApplication } from '@pluxel/host'
import { servicesPreset } from '@pluxel/services/preset'
import { External } from 'fixture-worker-owner'
import { Public } from './public'
import { Feature } from './feature'
import { Private } from './private'
export const product = { title: 'Modules probe' }
export default defineHostApplication(async startup => ({
 plugins: [plugin(Public), plugin(Feature), plugin(External, { autoStart: true }), plugin(Private, { autoStart: true })],
 services: await servicesPreset(startup, { workbench: false }),
 coreConfig: { vault: { backend: 'bindings' } },
 document: 'session',
 prepare({ host, startup }) { startup.bindings.capture?.(host) },
}))
`,
			),
		])

		const ownerPipeline = createPluginBuildPipeline({ root: owner, workbench: false })
		await runPack({
			cwd: owner,
			entry: { index: 'src/external.ts' },
			format: 'esm',
			fixedExtension: true,
			dts: false,
			deps: { neverBundle: [/^@pluxel\//] },
			plugins: ownerPipeline.plugins,
			inputOptions: ownerPipeline.inputOptions,
		})

		const appOptions: { delivery: 'modules' | 'standalone'; variant: 'headless' | 'workbench' } = {
			delivery: 'modules',
			variant: 'headless',
		}
		const appPlugin = pluxelApplication(appOptions as { delivery: 'modules'; variant: 'headless' })
		// Mutating caller options after plugin creation must not alter frozen delivery/variant.
		appOptions.delivery = 'standalone'
		appOptions.variant = 'workbench'
		await runPack({
			cwd: application,
			entry: 'src/app.ts',
			plugins: [appPlugin],
		})

		await rename(resolve(application, 'dist'), deployed)
		await Promise.all([
			rm(resolve(application, 'src'), { recursive: true }),
			rm(resolve(owner, 'src'), { recursive: true }),
		])
		const ownerInventory = JSON.parse(
			await readFile(resolve(owner, 'dist/artifacts/node/pluxel-node-artifacts.json'), 'utf8'),
		) as { artifacts: Array<{ key: string; file: string }> }
		const localInventory = JSON.parse(
			await readFile(resolve(deployed, 'artifacts/node/pluxel-node-artifacts.json'), 'utf8'),
		) as { artifacts: Array<{ key: string; file: string }> }
		expect(ownerInventory.artifacts).toHaveLength(1)
		expect(localInventory.artifacts).toHaveLength(1)
		const externalArtifact = ownerInventory.artifacts[0]!
		const localArtifact = localInventory.artifacts[0]!
		expect(externalArtifact.key).not.toBe(localArtifact.key)
		await expect(
			readFile(resolve(deployed, 'artifacts/node', externalArtifact.file)),
		).rejects.toMatchObject({ code: 'ENOENT' })

		await mkdir(resolve(deployed, 'public'))
		await writeFile(
			resolve(deployed, 'public/index.html'),
			'<!doctype html><script src="/main.js"></script><p>Compiled product</p>',
		)
		await writeFile(resolve(deployed, 'public/main.js'), 'console.log("compiled")')
		await createDistributionManifest(deployed)
		const outputPackage = JSON.parse(await readFile(resolve(deployed, 'package.json'), 'utf8'))
		expect(outputPackage.dependencies).toEqual({
			'@pluxel/core': hostRange,
			'@pluxel/host': hostRange,
			'@pluxel/services': hostRange,
			'fixture-worker-owner': '1.0.0',
		})
		expect(outputPackage.exports['./feature']).toBe('./feature.mjs')
		expect(outputPackage.exports['./__proto__']).toBe('./__proto__.mjs')
		const manifest = await readFile(resolve(deployed, 'pluxel-distribution.json'))
		expect(JSON.parse(manifest.toString()).producer.kind).toBe('modules-application')
		const { privateKey, publicKey } = generateKeyPairSync('ed25519')
		const statement = createDistributionStatement(manifest, { version: '1.0.0' })
		const sig = sign(
			null,
			createDistributionDssePreAuthenticationEncoding(DISTRIBUTION_DSSE_PAYLOAD_TYPE, statement),
			privateKey,
		).toString('base64')
		await writeFile(
			resolve(deployed, DISTRIBUTION_ENVELOPE_FILE),
			serializeDistributionDsseEnvelope(
				createDistributionDsseEnvelope(statement, [
					{ keyid: fingerprintDistributionKey(publicKey), sig },
				]),
			),
		)
		// Vite receives the compiled factory, never the deleted TS source or native bootstrap.
		await writeFile(
			resolve(root, 'vite.config.mjs'),
			`import {vitePreset} from '@pluxel/services/vite'; export default {logLevel:'error',cacheDir:'.vite',plugins:[...vitePreset({entry:'relocated/app.mjs',bindings:{capture:host=>{globalThis.__modulesHost=host}}}),{name:'fixture:modules-server',configureServer(server){globalThis.__modulesServer=server}}]}`,
		)
		await setOutputPermissions(deployed, false)

		const expectedWorkerResults = [
			{
				owner: 'external',
				value: 42,
				url: pathToFileURL(resolve(owner, 'dist/artifacts/node', externalArtifact.file)).href,
			},
			{
				owner: 'local',
				value: 42,
				url: pathToFileURL(resolve(deployed, 'artifacts/node', localArtifact.file)).href,
			},
		]
		const parseWorkerResults = (stdout: string) =>
			stdout
				.split('\n')
				.filter((line) => line.startsWith('WORKER_RESULT '))
				.map((line) => JSON.parse(line.slice('WORKER_RESULT '.length)))

		const shared = `const {default:assert}=await import('node:assert/strict'); const app=await import(${JSON.stringify(pathToFileURL(resolve(deployed, 'app.mjs')).href)}); assert.equal(app.product.title,'Modules probe'); const startup={root:${JSON.stringify(root)},mode:'production',env:{},bindings:{}}; const declared=await app.default(startup); const [pub,feature,_external,local]=declared.plugins.map(({plugin})=>plugin); assert.deepEqual(pub.definitionAddress(),{entry:{kind:'package-root',packageName:'@fixture/modules'},exportName:'Public'}); assert.deepEqual(feature.definitionAddress(),{entry:{kind:'package-subpath',packageName:'@fixture/modules',subpath:'./feature'},exportName:'Feature'}); assert.equal(local.definitionAddress().entry.kind,'source-entry'); assert.equal((await import(${JSON.stringify(pathToFileURL(resolve(deployed, 'index.mjs')).href)})).Public,pub);`

		const listener = createServer()
		await new Promise<void>((ready) => listener.listen(0, '127.0.0.1', ready))
		const port = (listener.address() as { port: number }).port
		await new Promise<void>((closed) => listener.close(() => closed()))

		const [native, vite] = await Promise.all([
			promisify(execFile)(
				process.execPath,
				[
					'--input-type=module',
					'-e',
					`const {runHostApplication}=await import('@pluxel/host'); const host=await runHostApplication({entry:${JSON.stringify(resolve(deployed, 'app.mjs'))},startup:{root:${JSON.stringify(root)},mode:'production',env:{},bindings:{}},sharedPackages:['@pluxel/services','@pluxel/commands']}); try{` +
						shared +
						`assert.equal((await import(${JSON.stringify(pathToFileURL(resolve(deployed, '__proto__.mjs')).href)})).value,'Prototype public module');assert.equal(host.catalog().entries.length,4)}finally{await host.close()}`,
				],
				{ cwd: root, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 },
			),
			promisify(execFile)(
				process.execPath,
				[
					'--input-type=module',
					'-e',
					`import assert from 'node:assert/strict'; const {runViteApplication}=await import('@pluxel/host-vite/run'); const session=await runViteApplication({root:${JSON.stringify(root)},configFile:'vite.config.mjs'});try{assert.equal(globalThis.__modulesHost.catalog().entries.length,4);assert.equal((await globalThis.__modulesServer.environments.pluxel.runner.import(${JSON.stringify(resolve(deployed, '__proto__.mjs'))})).value,'Prototype public module');const url='http://127.0.0.1:'+process.env.PLUXEL_HOST_PORT;assert.match(await fetch(url+'/nested/page',{headers:{accept:'text/html'}}).then(r=>r.text()),/Compiled product/);assert.equal((await fetch(url+'/main.js')).status,200);for(const path of ['/@vite/client','/node_modules/x','/__pluxel/dev-console'])assert.equal((await fetch(url+path,{headers:{accept:'text/html'}})).status,404)}finally{await session.close()}`,
				],
				{
					cwd: root,
					env: {
						...process.env,
						NODE_ENV: 'production',
						PLUXEL_HOST_PORT: String(port),
						PLUXEL_HOST_BIND: '127.0.0.1',
					},
					timeout: 20_000,
					maxBuffer: 4 * 1024 * 1024,
				},
			),
		])
		expect(parseWorkerResults(native.stdout)).toHaveLength(2)
		expect(parseWorkerResults(native.stdout)).toEqual(expect.arrayContaining(expectedWorkerResults))
		expect(parseWorkerResults(vite.stdout)).toHaveLength(2)
		expect(parseWorkerResults(vite.stdout)).toEqual(expect.arrayContaining(expectedWorkerResults))

		await expect(verifyDistribution(deployed, [publicKey])).resolves.toMatchObject({
			code: 'verified',
		})
		await setOutputPermissions(deployed, true)
		await writeFile(
			resolve(deployed, 'app.mjs'),
			(await readFile(resolve(deployed, 'app.mjs'), 'utf8')) + '\n// corrupt\n',
		)
		await expect(
			promisify(execFile)(
				process.execPath,
				[
					'--input-type=module',
					'-e',
					`const {runHostApplication}=await import('@pluxel/host'); await runHostApplication({entry:${JSON.stringify(resolve(deployed, 'app.mjs'))},startup:{root:${JSON.stringify(root)},mode:'production',env:{},bindings:{}}})`,
				],
				{ cwd: root },
			),
		).rejects.toThrow(/modules application digest mismatch/)
	} finally {
		await setOutputPermissions(deployed, true).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== 'ENOENT') throw error
		})
		await rm(root, { recursive: true, force: true })
	}
}, 75_000)

it('compiles package-local imports and records actual entry names in relocatable modules output', async () => {
	const root = await mkdtemp(resolve(tmpdir(), 'pluxel-modules-imports-'))
	try {
		await linkPublishedWorkspacePackages(root, ['core', 'host'])
		await mkdir(resolve(root, 'src'))
		await mkdir(resolve(root, 'node_modules/fixture-value'))
		await writeFile(
			resolve(root, 'node_modules/fixture-value/package.json'),
			JSON.stringify({
				name: 'fixture-value',
				version: '1.0.0',
				type: 'module',
				exports: './index.js',
			}),
		)
		await writeFile(resolve(root, 'node_modules/fixture-value/index.js'), 'export const extra = 1')
		await writeFile(
			resolve(root, 'package.json'),
			JSON.stringify({
				name: '@fixture/imports',
				version: '1.0.0',
				type: 'module',
				imports: { '#value': './src/value.ts', '#external': 'fixture-value' },
				dependencies: { '@pluxel/host': hostRange, 'fixture-value': '1.0.0' },
			}),
		)
		await writeFile(resolve(root, 'src/value.ts'), 'export const value = 42')
		await writeFile(
			resolve(root, 'src/app.ts'),
			"import {defineHostApplication} from '@pluxel/host'; import {value} from '#value'; import {extra} from '#external'; export const product={title:String(value+extra)}; export default defineHostApplication(()=>({plugins:[]}))",
		)
		await expect(
			runPack({
				cwd: root,
				entry: 'src/app.ts',
				outputOptions: { entryFileNames: 'entries/[name].js' },
				plugins: [pluxelApplication({ delivery: 'modules', variant: 'headless' })],
			}),
		).rejects.toThrow(/compiled modules require \.mjs output/)
		await runPack({
			cwd: root,
			entry: 'src/app.ts',
			outputOptions: { entryFileNames: 'entries/[name]-[hash].mjs' },
			plugins: [pluxelApplication({ delivery: 'modules', variant: 'headless' })],
		})
		await rename(resolve(root, 'dist'), resolve(root, 'relocated'))
		await rm(resolve(root, 'src'), { recursive: true })
		const outputPackage = JSON.parse(
			await readFile(resolve(root, 'relocated/package.json'), 'utf8'),
		)
		const deployment = JSON.parse(
			await readFile(resolve(root, 'relocated/pluxel-deployment.json'), 'utf8'),
		)
		expect(outputPackage.exports['./app']).toMatch(/^\.\/entries\/app-.+\.mjs$/)
		expect(outputPackage.exports['./app']).toBe(`./${deployment.server.entry}`)
		const result = await promisify(execFile)(process.execPath, [
			'--input-type=module',
			'-e',
			`const m = await import(${JSON.stringify(resolve(root, 'relocated', deployment.server.entry))}); console.log(m.product.title)`,
		])
		expect(result.stdout.trim()).toBe('43')
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 40_000)
