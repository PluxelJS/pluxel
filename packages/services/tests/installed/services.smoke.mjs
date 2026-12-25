import { execFile as execFileCallback } from 'node:child_process'
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire, findPackageJSON } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { chromium } from 'playwright-core'
import { expect, it, afterAll } from 'vitest'
import { build } from 'vite'
import { packLocalPackages } from '../../../../scripts/pack-local-packages.mjs'

const execFile = promisify(execFileCallback)
const workspace = fileURLToPath(new URL('../../../../', import.meta.url))
const UNSELECTED_BACKEND_LOAD_PATTERN =
	/\/node_modules\/(?:@logtape\/(?:file|pretty)|capnweb|@pluxel\/workbench)(?:\/|$)|\/management(?:\/|[-.])/
const BARE_CONSOLE_SERVICE_LOAD_PATTERN = /\/node_modules\/@pluxel\/services(?:\/|$)/
const UNSELECTED_SQL_LOAD_PATTERN =
	/\/node_modules\/(?:drizzle-(?:orm|kit)|pg(?:-pool)?|@electric-sql\/pglite|@libsql\/[^/]+|libsql)(?:\/|$)/

it('does not confuse a pnpm peer suffix with a loaded optional module', () => {
	const packageUrl =
		'file:///tmp/node_modules/.pnpm/@pluxel+services@file+services.tgz_capnweb@0.12.0/node_modules/@pluxel/services/dist/node.mjs'
	expect(UNSELECTED_BACKEND_LOAD_PATTERN.test(packageUrl)).toBe(false)
	expect(BARE_CONSOLE_SERVICE_LOAD_PATTERN.test(packageUrl)).toBe(true)
	const bareConsoleUrl =
		'file:///tmp/node_modules/.pnpm/@pluxel+host@file+host.tgz_capnweb@0.12.0/node_modules/@pluxel/host/dist/index.mjs'
	expect(UNSELECTED_BACKEND_LOAD_PATTERN.test(bareConsoleUrl)).toBe(false)
	expect(BARE_CONSOLE_SERVICE_LOAD_PATTERN.test(bareConsoleUrl)).toBe(false)
	expect(
		UNSELECTED_BACKEND_LOAD_PATTERN.test(
			'file:///tmp/node_modules/.pnpm/capnweb@0.12.0/node_modules/capnweb/dist/index.js',
		),
	).toBe(true)
	expect(
		UNSELECTED_BACKEND_LOAD_PATTERN.test(
			'file:///tmp/node_modules/.pnpm/@pluxel+workbench@file+workbench.tgz/node_modules/@pluxel/workbench/dist/server.mjs',
		),
	).toBe(true)
	expect(
		UNSELECTED_SQL_LOAD_PATTERN.test(
			'file:///tmp/node_modules/.pnpm/@pluxel+services@file+services.tgz_drizzle-orm@0.45.4_pg@8.23.1/node_modules/@pluxel/commands/dist/pluxel.mjs',
		),
	).toBe(false)
	for (const name of [
		'drizzle-orm',
		'drizzle-kit',
		'pg',
		'pg-pool',
		'@electric-sql/pglite',
		'@libsql/client',
		'libsql',
	]) {
		expect(UNSELECTED_SQL_LOAD_PATTERN.test(`file:///tmp/node_modules/${name}/index.js`)).toBe(true)
	}
})
const run = async (file, args, cwd) => {
	try {
		return await execFile(file, args, { cwd, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 })
	} catch (error) {
		throw new Error(`${error.message}\n${error.stdout ?? ''}`, { cause: error })
	}
}

const checkServiceDeclarations = async (root, optional = false) => {
	const check = (config) =>
		run(join(workspace, 'node_modules/.bin/tsc'), ['--project', config], root)
			.then(() => ({ failed: false, diagnostics: [] }))
			.catch((error) => ({
				failed: true,
				diagnostics: String(error.cause?.stdout ?? '')
					.trim()
					.split(/\r?\n/),
			}))
	const declarations = await check('tsconfig.json')
	// The installed Elysia declarations can fail library checking on their own.
	// Compare the complete diagnostics under the same installed dependencies and options.
	await writeFile(
		join(root, 'elysia-baseline.ts'),
		"import { Elysia } from 'elysia'\nvoid Elysia\n",
	)
	await writeFile(
		join(root, 'tsconfig.elysia-baseline.json'),
		JSON.stringify({ extends: './tsconfig.json', files: ['elysia-baseline.ts'] }),
	)
	const elysia = await check('tsconfig.elysia-baseline.json')
	for (const diagnostic of elysia.diagnostics) {
		if (diagnostic.startsWith(' ')) continue
		expect(diagnostic).toMatch(
			/^node_modules\/\.pnpm\/elysia@2\.0\.0-rc\.5(?:_[^/]+)?\/node_modules\/elysia\/dist\/[^\s]+\.d\.ts\(\d+,\d+\): error TS\d+:/,
		)
	}
	// capnweb 0.13.1 spreads a Promise union as a tuple tail.
	// These two diagnostics remain exact; all other errors must match the pure Elysia import.
	const upstreamDiagnostics = optional
		? [333, 469].map(
				(column) =>
					`node_modules/.pnpm/capnweb@0.13.1/node_modules/capnweb/dist/index.d.ts(72,${column}): error TS2574: A rest element type must be an array type.`,
			)
		: []
	expect(declarations.diagnostics).toEqual([...upstreamDiagnostics, ...elysia.diagnostics])
	if (declarations.failed)
		process.stdout.write(
			`KNOWN_UPSTREAM_DECLARATION_ERRORS: ${optional ? 'capnweb 0.13.1 TS2574 and ' : ''}pure Elysia import baseline; no additional installed declaration errors\n`,
		)
}

const checkInstalledBrowserFs = async (root) => {
	const fixture = join(root, 'browser-fs.mjs')
	await writeFile(
		fixture,
		await readFile(new URL('./native/fs-browser.mjs', import.meta.url), 'utf8'),
	)
	const result = await build({
		root,
		configFile: false,
		logLevel: 'error',
		build: {
			write: false,
			target: 'esnext',
			minify: false,
			lib: { entry: fixture, formats: ['es'] },
		},
	})
	const output = (Array.isArray(result) ? result[0] : result).output
	const entry = output.find((item) => item.type === 'chunk' && item.isEntry)
	expect(entry).toBeDefined()
	const scripts = new Map(
		output.filter((item) => item.type === 'chunk').map((item) => [item.fileName, item.code]),
	)
	const browser = process.env.PLAYWRIGHT_WS_ENDPOINT
		? await chromium.connect(process.env.PLAYWRIGHT_WS_ENDPOINT, { timeout: 10_000 })
		: await chromium.launch({ headless: true })
	let context
	try {
		context = await browser.newContext()
		const requests = []
		await context.route('https://installed-fs.test/**', (route) => {
			const path = new URL(route.request().url()).pathname.slice(1)
			requests.push(path)
			if (path === 'outbound.json')
				return route.fulfill({ contentType: 'application/json', body: '{"browser":true}' })
			return route.fulfill(
				path === ''
					? { contentType: 'text/html', body: '<!doctype html><title>Installed filesystem</title>' }
					: { contentType: 'text/javascript', body: scripts.get(path) ?? '' },
			)
		})
		const page = await context.newPage()
		const errors = []
		page.on('pageerror', (error) => errors.push(error.message))
		await page.goto('https://installed-fs.test/')
		// Keep the browser import outside Vitest's SSR transformation of this test module.
		const load = `import(${JSON.stringify(`/${entry.fileName}`)})`
		expect(await page.evaluate(`${load}.then((runtime) => runtime.memory())`)).toBe('MEMORY')
		for (const file of entry.dynamicImports) expect(requests).not.toContain(file)
		expect(await page.evaluate(load + '.then((runtime) => runtime.outboundHttp())')).toEqual({
			data: { browser: true },
			denied: 'origin_denied',
		})
		expect(requests.filter((path) => path === 'outbound.json')).toHaveLength(1)
		expect(await page.evaluate(`${load}.then((runtime) => runtime.persisted())`)).toEqual({
			content: 'PERSISTED',
			empty: '',
			binary: [0, 1, 255],
			readonly: 'EROFS',
			missingOtherOwner: 'ENOENT',
			rounds: Array.from({ length: 3 }, () => ({
				content: 'PERSISTED',
				otherOwner: 'OWNER-B',
				closed: 'EBADF',
			})),
		})
		const bootstrap = await page.evaluate(`${load}.then((runtime) => runtime.corruptConfig())`)
		expect(bootstrap).toMatchObject({
			cause: 'YAMLException',
			closed: 'EBADF',
			text: '{broken',
			unchanged: true,
		})
		expect(bootstrap.failure).toMatch(/Cannot load pluxel\.yaml/)
		expect(errors).toEqual([])
	} finally {
		try {
			await context?.close()
		} finally {
			await browser.close()
		}
	}
}

const BASE_SERVICES_PACKAGES = [
	'@pluxel/core',
	'@pluxel/host',
	'@pluxel/commands',
	'@pluxel/services',
	'valibot-form',
]
const OPTIONAL_UI_PACKAGES = [
	'@pluxel/workbench',
	'@pluxel/rolldown',
	'@pluxel/test',
	'@pluxel/agent-sdk',
]
const HOST_VITE_PACKAGES = ['@pluxel/host-vite']
const ALL_SMOKE_PACKAGES = [
	...BASE_SERVICES_PACKAGES,
	...OPTIONAL_UI_PACKAGES,
	...HOST_VITE_PACKAGES,
]

let sharedTarballRoot
let packedTarballsPromise

const getPackedTarballs = () => {
	packedTarballsPromise ??= (async () => {
		sharedTarballRoot = await mkdtemp(join(tmpdir(), 'pluxel-services-tarballs-'))
		const packed = await packLocalPackages(ALL_SMOKE_PACKAGES, {
			outDir: sharedTarballRoot,
			includeClosure: false,
			concurrency: 4,
		})
		return new Map(packed.map((entry) => [entry.name, `file:${entry.tarball}`]))
	})()
	return packedTarballsPromise
}

afterAll(async () => {
	if (sharedTarballRoot) await rm(sharedTarballRoot, { recursive: true, force: true })
})

const selectPackedDependencies = async (names) => {
	const tarballs = await getPackedTarballs()
	return Object.fromEntries(names.map((name) => [name, tarballs.get(name)]))
}

const packBaseServices = () => selectPackedDependencies(BASE_SERVICES_PACKAGES)

it('persists native Stores through independent tarballs and keeps native browser imports isolated', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-state-consumer-'))
	try {
		const dependencies = await packBaseServices()
		const nodeTypes = JSON.parse(
			await readFile(
				join(workspace, 'packages/core/node_modules/@types/node/package.json'),
				'utf8',
			),
		).version
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({
				name: 'independent-state-consumer',
				private: true,
				type: 'module',
				dependencies,
				devDependencies: { '@types/node': nodeTypes },
			}),
		)
		await writeFile(
			join(root, 'pnpm-workspace.yaml'),
			JSON.stringify({ packages: ['.'], overrides: dependencies }),
		)
		await run(
			'pnpm',
			['--dir', root, 'install', '--no-frozen-lockfile', '--prefer-offline', '--ignore-scripts'],
			workspace,
		)
		for (const name of Object.keys(dependencies))
			expect(await realpath(join(root, 'node_modules', name))).not.toContain(workspace)
		const installed = await readdir(join(root, 'node_modules/.pnpm'))
		expect(installed.some((name) => /^(?:pg@|@electric-sql\+pglite)/.test(name))).toBe(false)
		await writeFile(join(root, 'native.mjs'), stateConsumer)
		await writeFile(join(root, 'native-guard.mjs'), stateNativeGuard)
		const native = await run(process.execPath, ['native-guard.mjs'], root)
		expect(native.stdout).toContain('ISOLATED_STATE_STORE_REOPEN_FLUSH_OK')
		await writeFile(join(root, 'consumer.ts'), stateTypeConsumer)
		await writeFile(
			join(root, 'tsconfig.json'),
			JSON.stringify({
				compilerOptions: {
					strict: true,
					skipLibCheck: false,
					noEmit: true,
					module: 'NodeNext',
					target: 'ESNext',
					types: ['node'],
				},
				files: ['consumer.ts'],
			}),
		)
		await run(join(workspace, 'node_modules/.bin/tsc'), ['--project', 'tsconfig.json'], root)

		const entry = join(root, 'native-browser.mjs')
		await writeFile(entry, stateBrowserConsumer)
		const modules = []
		const result = await build({
			root,
			configFile: false,
			logLevel: 'error',
			plugins: [
				{
					name: 'installed-state-browser-boundary',
					generateBundle() {
						modules.push(...this.getModuleIds())
					},
				},
			],
			build: { write: false, target: 'esnext', minify: false, lib: { entry, formats: ['es'] } },
		})
		const output = (Array.isArray(result) ? result[0] : result).output
		const chunk = output.find((item) => item.type === 'chunk' && item.isEntry)
		expect(chunk).toBeDefined()
		expect(
			modules.some((id) =>
				/@pluxel(?:\+|\/)(?:host|services)|(?:^|:)node:|browser-external/.test(id),
			),
		).toBe(false)
		await writeFile(join(root, 'native-browser.bundle.mjs'), chunk.code)
		await writeFile(join(root, 'browser-check.mjs'), stateBrowserCheck)
		const browser = await run(process.execPath, ['browser-check.mjs'], root)
		expect(browser.stdout).toContain('ISOLATED_STATE_NATIVE_BROWSER_OK')
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 90_000)

it('ships the patched filesystem to independent Node and browser consumers with its declarations and notices', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-fs-consumer-'))
	try {
		const dependencies = await packBaseServices()
		const nodeTypes = JSON.parse(
			await readFile(
				join(workspace, 'packages/core/node_modules/@types/node/package.json'),
				'utf8',
			),
		).version
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({
				name: 'independent-service-consumer',
				private: true,
				type: 'module',
				dependencies,
				devDependencies: { '@types/node': nodeTypes },
			}),
		)
		await writeFile(
			join(root, 'pnpm-workspace.yaml'),
			JSON.stringify({ packages: ['.'], overrides: dependencies }),
		)
		await run(
			'pnpm',
			['--dir', root, 'install', '--no-frozen-lockfile', '--prefer-offline', '--ignore-scripts'],
			workspace,
		)
		for (const name of Object.keys(dependencies))
			expect(await realpath(join(root, 'node_modules', name))).not.toContain(workspace)
		const installed = await readdir(join(root, 'node_modules/.pnpm'))
		expect(installed.some((name) => name.startsWith('elysia@'))).toBe(false)
		expect(installed.some((name) => /^(?:@zenfs\+|kerium@|utilium@|memium@)/.test(name))).toBe(
			false,
		)
		const corePackage = await realpath(join(root, 'node_modules/@pluxel/core'))
		for (const file of [
			'README.md',
			'patches/@zenfs__core@2.8.3.patch',
			'patches/@zenfs__dom@1.2.14.patch',
			'patches/@zenfs__streams@1.0.2.patch',
			'@zenfs/core/LICENSE.md',
			'@zenfs/dom/LICENSE.md',
			'buffer/LICENSE',
		]) {
			const notice = await readFile(join(corePackage, 'dist/third-party', file), 'utf8')
			expect(notice.length).toBeGreaterThan(0)
		}
		await writeFile(join(root, 'fs.mjs'), fsConsumer)
		const filesystem = await run(process.execPath, ['fs.mjs'], root)
		expect(filesystem.stdout).toContain('ISOLATED_FS_OK')
		expect(filesystem.stdout).toContain('ISOLATED_CORE_CONFIG_OK')

		await writeFile(join(root, 'consumer.ts'), fsTypeConsumer)
		await writeFile(
			join(root, 'tsconfig.json'),
			JSON.stringify({
				compilerOptions: {
					strict: true,
					skipLibCheck: false,
					noEmit: true,
					module: 'NodeNext',
					target: 'ESNext',
					types: [],
				},
				files: ['consumer.ts'],
			}),
		)
		await run(join(workspace, 'node_modules/.bin/tsc'), ['--project', 'tsconfig.json'], root)
		await checkInstalledBrowserFs(root)
		// A separately installed native SDK must interoperate with the patched, inlined Core runtime.
		const nativeVersion = JSON.parse(
			await readFile(
				join(workspace, 'packages/core/node_modules/@zenfs/core/package.json'),
				'utf8',
			),
		).version
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({
				name: 'independent-service-consumer',
				private: true,
				type: 'module',
				dependencies: { ...dependencies, '@zenfs/core': nativeVersion },
				devDependencies: { '@types/node': nodeTypes },
			}),
		)
		await run(
			'pnpm',
			['--dir', root, 'install', '--no-frozen-lockfile', '--prefer-offline', '--ignore-scripts'],
			workspace,
		)
		await writeFile(
			join(root, 'consumer.ts'),
			`
import type {ZenFsConfig, Backend, FileSystem} from '@pluxel/core/fs';
import {CopyOnWrite, InMemory} from '@zenfs/core';
import type {BackendConfiguration} from '@zenfs/core';
const borrowed: FileSystem = await InMemory.create({label:'borrowed-native'});
const backend: Backend = InMemory;
const nested = {
 backend:CopyOnWrite,
 readable:borrowed,
 writable:{backend:InMemory,label:'native-writable'},
} satisfies BackendConfiguration<typeof CopyOnWrite>;
const config: ZenFsConfig = {
 mounts:{'/':borrowed,'/custom':{backend,label:'custom'},'/nested':nested},
};
const typed: ZenFsConfig<{'/':typeof CopyOnWrite}> = {mounts:{'/':nested}};
void config; void typed;
`,
		)
		await run(join(workspace, 'node_modules/.bin/tsc'), ['--project', 'tsconfig.json'], root)
		await writeFile(
			join(root, 'native-backend.mjs'),
			`
import assert from 'node:assert/strict';
import {InMemory} from '@pluxel/core/fs';
import * as native from '@zenfs/core';
import {createHost} from '@pluxel/host';
import {requireFs} from '@pluxel/core/internal';
assert.notStrictEqual(InMemory,native.InMemory);
const borrowed=await native.InMemory.create({label:'borrowed-native'});
await borrowed.ready();
let created=0;
const backend={...native.InMemory,name:'NativeCustom',create(options){created++;return native.InMemory.create(options)}};
const host=await createHost({plugins:[],coreConfig:{zenfs:{mounts:{
 '/':borrowed,
 '/custom':{backend,label:'owned-custom'},
 '/nested':{backend:native.CopyOnWrite,readable:{backend:native.InMemory},writable:{backend:native.InMemory}},
}}}});
try {
 const io=await requireFs(host.ctx).directory('custom/data');
 await io.writeFile('value','EXTERNAL-NATIVE-BACKEND');
 assert.equal(await io.readFile('value','utf8'),'EXTERNAL-NATIVE-BACKEND');
 assert.equal(created,1);
 const nested=await requireFs(host.ctx).directory('nested/data');
 await nested.writeFile('value','NESTED-NATIVE-BACKEND');
 assert.equal(await nested.readFile('value','utf8'),'NESTED-NATIVE-BACKEND');
} finally {await host.close()}
const reopened=await createHost({plugins:[],coreConfig:{zenfs:{mounts:{'/':borrowed}}}});
try {await (await requireFs(reopened.ctx).directory('still-open')).writeFile('value','BORROWED')}
finally {await reopened.close()}
console.log('EXTERNAL_NATIVE_ZENFS_OK');
`,
		)
		const native = await run(process.execPath, ['native-backend.mjs'], root)
		expect(native.stdout).toContain('EXTERNAL_NATIVE_ZENFS_OK')
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 90_000)

it('consumes real service tarballs outside the workspace with isolated declarations and lazy ESM imports', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-services-consumer-'))
	try {
		const dependencies = await packBaseServices()
		const nodeTypes = JSON.parse(
			await readFile(
				join(workspace, 'packages/core/node_modules/@types/node/package.json'),
				'utf8',
			),
		).version
		const elysiaRequire = createRequire(
			await realpath(join(workspace, 'packages/services/node_modules/elysia/package.json')),
		)
		const bunTypes = JSON.parse(
			await readFile(elysiaRequire.resolve('@types/bun/package.json'), 'utf8'),
		).version
		// Retain the existing optional HTTP fixture; the FS receiver test installs neither package.
		const typeboxVersion = JSON.parse(
			await readFile(findPackageJSON(pathToFileURL(elysiaRequire.resolve('typebox'))), 'utf8'),
		).version
		const elysiaVersion = JSON.parse(
			await readFile(join(workspace, 'packages/services/node_modules/elysia/package.json'), 'utf8'),
		).version
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({
				name: 'independent-service-consumer',
				private: true,
				type: 'module',
				dependencies,
				devDependencies: {
					'@types/node': nodeTypes,
					'@types/bun': bunTypes,
					elysia: elysiaVersion,
					typebox: typeboxVersion,
				},
			}),
		)
		await writeFile(
			join(root, 'pnpm-workspace.yaml'),
			JSON.stringify({ packages: ['.'], overrides: { ...dependencies, typebox: typeboxVersion } }),
		)
		await run(
			'pnpm',
			['--dir', root, 'install', '--no-frozen-lockfile', '--prefer-offline', '--ignore-scripts'],
			workspace,
		)
		for (const name of Object.keys(dependencies))
			expect(await realpath(join(root, 'node_modules', name))).not.toContain(workspace)
		const installed = await readdir(join(root, 'node_modules/.pnpm'))
		expect(
			installed.some((name) => /^(?:@pluxel\+runtime|pg@|@electric-sql\+pglite)/.test(name)),
		).toBe(false)
		await writeFile(join(root, 'consumer.mjs'), consumer)
		const result = await run(process.execPath, ['consumer.mjs'], root)
		expect(result.stdout).toContain('ISOLATED_SERVICES_OK')
		await writeFile(join(root, 'consumer.ts'), typeConsumer)
		await writeFile(
			join(root, 'tsconfig.json'),
			JSON.stringify({
				compilerOptions: {
					strict: true,
					noEmit: true,
					module: 'NodeNext',
					target: 'ESNext',
					types: ['node', 'bun'],
				},
				files: ['consumer.ts'],
			}),
		)
		await checkServiceDeclarations(root)
		// Verify explicit service composition and the official headless preset without browser peers.
		await writeFile(join(root, 'explicit.mjs'), explicitServicesConsumer)
		const explicitResult = await run(process.execPath, ['explicit.mjs'], root)
		expect(explicitResult.stdout).toContain('ISOLATED_EXPLICIT_SERVICES_OK')
		// Management must work before Workbench or browser peers are installed.
		await writeFile(join(root, 'headless.mjs'), headlessManagementConsumer)
		const headless = await run(process.execPath, ['headless.mjs'], root)
		expect(headless.stdout).toContain('ISOLATED_MANAGEMENT_OK')
		await writeFile(join(root, 'headless.ts'), headlessManagementConsumer + headlessManagementTypes)
		// Expand the same genuinely installed consumer to the optional UI/development plane.
		Object.assign(dependencies, await selectPackedDependencies(OPTIONAL_UI_PACKAGES))
		const reactTypes = JSON.parse(
			await readFile(
				join(workspace, 'packages/workbench/node_modules/@types/react/package.json'),
				'utf8',
			),
		).version

		const installedVite = JSON.parse(
			await readFile(join(workspace, 'packages/host-vite/node_modules/vite/package.json'), 'utf8'),
		)
		const viteSpecifier =
			installedVite.name === 'vite'
				? installedVite.version
				: `npm:${installedVite.name}@${installedVite.version}`
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({
				name: 'independent-service-consumer',
				private: true,
				type: 'module',
				dependencies,
				devDependencies: {
					'@types/node': nodeTypes,
					'@types/bun': bunTypes,
					typebox: typeboxVersion,
					'@types/react': reactTypes,
					vite: viteSpecifier,
					elysia: elysiaVersion,
				},
			}),
		)
		await writeFile(
			join(root, 'pnpm-workspace.yaml'),
			JSON.stringify({ packages: ['.'], overrides: { ...dependencies, typebox: typeboxVersion } }),
		)
		await run(
			'pnpm',
			['--dir', root, 'install', '--no-frozen-lockfile', '--prefer-offline', '--ignore-scripts'],
			workspace,
		)
		await writeFile(join(root, 'node-test.mjs'), nodeTestConsumer)
		const nodeTestResult = await run(process.execPath, ['node-test.mjs'], root)
		expect(nodeTestResult.stdout).toContain('ISOLATED_NODE_TEST_OK')
		Object.assign(dependencies, await selectPackedDependencies(HOST_VITE_PACKAGES))
		const consumerManifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({ ...consumerManifest, dependencies }),
		)
		await writeFile(
			join(root, 'pnpm-workspace.yaml'),
			JSON.stringify({ packages: ['.'], overrides: { ...dependencies, typebox: typeboxVersion } }),
		)
		await run(
			'pnpm',
			['--dir', root, 'install', '--no-frozen-lockfile', '--prefer-offline', '--ignore-scripts'],
			workspace,
		)
		await writeFile(join(root, 'bare-console.mjs'), bareConsoleConsumer)
		const bareConsoleResult = await run(process.execPath, ['bare-console.mjs'], root)
		expect(bareConsoleResult.stdout).toContain('ISOLATED_BARE_CONSOLE_OK')
		await writeFile(join(root, 'optional.mjs'), optionalConsumer)
		const optionalResult = await run(process.execPath, ['optional.mjs'], root)
		expect(optionalResult.stdout).toContain('ISOLATED_WORKBENCH_OK')
		await writeFile(join(root, 'consumer.ts'), typeConsumer + optionalTypeConsumer)
		const typeConfig = JSON.parse(await readFile(join(root, 'tsconfig.json'), 'utf8'))
		await writeFile(
			join(root, 'tsconfig.json'),
			JSON.stringify({ ...typeConfig, files: ['consumer.ts', 'headless.ts'] }),
		)
		process.stdout.write('ISOLATED_OPTIONAL_SERVICE_RUNTIMES_OK\n')
		await checkServiceDeclarations(root, true)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 180_000)

const stateNativeGuard = `
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
const loads = []
const hooks = registerHooks({ load(url, context, next) {
 loads.push(url)
 return next(url, context)
} })
try {
 await import('./native.mjs')
 assert.equal(loads.some(url => url.endsWith('/native.mjs')), true, 'observe the actual consumer module graph')
 assert.equal(loads.some(url => ${UNSELECTED_SQL_LOAD_PATTERN}.test(url)), false, 'State must not load Drizzle or unselected SQL drivers')
} finally { hooks.deregister() }
`

const stateConsumer = `
import assert from 'node:assert/strict'
import * as nativeFs from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { BasePlugin, Plugin } from '@pluxel/core'
import { __setPluginDefinition, PLUGIN_LOWERING_ABI_VERSION } from '@pluxel/core/toolchain'
import { plugin, createHost } from '@pluxel/host'
import { Passthrough } from '@pluxel/core/fs'
import { requireStateHost, requireHostDocuments } from '@pluxel/core/internal'
import { batch, createStore, Store } from '@pluxel/core/store'
const prefix = fileURLToPath(new URL('./state/', import.meta.url))
await nativeFs.promises.mkdir(prefix,{recursive:true})
let owner
class Owner extends BasePlugin {
 async init() {
  this.state = this.ctx.state
  assert.equal(this.state, this.ctx.state)
  this.store = await this.state.open({ seed: 'first-open' }, { durable: true })
  assert.ok(this.store instanceof Store)
  assert.equal('flush' in this.store, false)
  assert.deepEqual(await Promise.all([this.state.open({}), this.state.open({})]), [this.store, this.store])
  owner = this
 }
}
Plugin()(Owner)
__setPluginDefinition(Owner, {
 abiVersion: PLUGIN_LOWERING_ABI_VERSION, kind: 'plugin',
 definition: { entry: { kind: 'package-root', packageName: 'independent-state-consumer' }, exportName: 'Owner' },
})
async function open() {
 const host = await createHost({ plugins: [plugin(Owner)], coreConfig: { zenfs: { mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } }, durableMounts: ['/'] } } })
 await host.start()
 const started = await host.startNode(Owner)
 assert.equal(started.core.status, 'committed')
 assert.equal(started.core.summary.lifecycleReport.ok, true)
 return host
}
let host = await open()
const firstStore = owner.store
try {
 const names = createStore(() => owner.store.state.items?.map(item => item.name))
 const seen = []
 const subscription = names.subscribe(value => seen.push(value))
 try {
  batch(() => {
   owner.store.setState(() => ({ items: [{ name: 'confirmed', count: 3 }] }))
   owner.store.setState(previous => ({ ...previous, enabled: true }))
  })
  assert.deepEqual(seen, [['confirmed']])
  assert.ok(Object.isFrozen(owner.store.state.items[0]))
 } finally { subscription.unsubscribe() }
 await owner.state.flush()
 const manager = requireStateHost(host.ctx)
 const status = manager.status().find((item) => item.identity.kind === 'plugin')
 assert.equal(status.phase, 'active')
 assert.equal(status.savedRevision, status.revision)
 assert.equal(status.outcome, 'confirmed')
 const files = await readdir(prefix + '/services/state/nodes')
 assert.equal(files.length, 1)
 const snapshot = JSON.parse(await readFile(prefix + '/services/state/nodes/' + files[0], 'utf8'))
 assert.equal(snapshot.formatVersion, 1)
 assert.equal(JSON.stringify(snapshot.state), JSON.stringify(owner.store.state))
 await requireHostDocuments(host.ctx, 'private').put('config.json', '{"profile":"confirmed"}')
} finally { await host.close() }
await assert.rejects(owner.state.flush())
firstStore.setState(previous => ({ ...previous, stale: 'must-not-persist' }))
host = await open()
try {
 assert.notEqual(owner.store, firstStore)
 assert.deepEqual(owner.store.state.items, [{ name: 'confirmed', count: 3 }])
 assert.equal(owner.store.state.enabled, true)
 assert.equal(owner.store.state.stale, undefined)
 assert.equal(await requireHostDocuments(host.ctx, 'private').getText('config.json'), '{"profile":"confirmed"}')
 owner.store.setState(() => ({}))
 await owner.state.flush()
} finally { await host.close() }
host = await open()
try {
 assert.deepEqual(owner.store.state, {})
}
finally { await host.close() }
console.log('ISOLATED_STATE_STORE_REOPEN_FLUSH_OK')
`

const stateTypeConsumer = `
import { type PluginContext, type RootContext, type StateStatus } from '@pluxel/core'
import { requireStateHost, requireHostDocuments } from '@pluxel/core/internal'
import { batch, createStore, type Store } from '@pluxel/core/store'
interface State { items: { name: string }[] }
export async function consumer(ctx: PluginContext) {
 const state = ctx.state
 const store: Store<State> = await state.open({ items: [] }, { durable: true })
 const projection = createStore(() => store.state.items)
 batch(() => store.setState(() => ({ items: [{ name: 'typed' }] })))
 // @ts-expect-error The native Store preserves the domain type.
 store.setState(() => ({ items: [{ name: 123 }] }))
 // @ts-expect-error Initial state is a JSON value.
 await state.open(undefined)
 // @ts-expect-error Initial state cannot be a lazy initializer.
 await state.open(() => ({ items: [] }))
 await state.flush()
 return projection.get()
}
export function hostConsumer(ctx: RootContext) {
 const statuses: readonly StateStatus[] = requireStateHost(ctx).status()
 return statuses
}
`

const stateBrowserConsumer = `
import { createStore } from '@pluxel/core/store'
export function summary() {
 const store = createStore({ items: [{ name: 'browser-native' }] })
 const name = createStore(() => store.state.items[0].name)
 return { name: name.get() }
}
`

const stateBrowserCheck = `
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
const hook = registerHooks({ load(url, context, next) {
 if (/^node:fs|@pluxel(?:\\+|\\/)(?:host|services)/.test(url))
  throw new Error('Native Store browser graph loaded a Host or filesystem implementation: ' + url)
 return next(url, context)
} })
try {
 const { summary } = await import('./native-browser.bundle.mjs')
 assert.deepEqual(summary(), { name: 'browser-native' })
} finally { hook.deregister() }
console.log('ISOLATED_STATE_NATIVE_BROWSER_OK')
`

const fsTypeConsumer = `
import * as nativeFs from 'node:fs'
import {createEmbeddedHost} from '@pluxel/host/embedded'
import type { LogTapeConfig, RuntimeLogging } from '@pluxel/core/logging'
import {InMemory,Passthrough,type FsPromises,type ZenFsConfig} from '@pluxel/core/fs'
import {requireFs} from '@pluxel/core/internal'
import {IndexedDB} from '@pluxel/core/fs/browser'
const nodeConfig={ mounts: { '/': {backend:Passthrough,fs:nativeFs,prefix:'/data'} }, readOnly: true, durableMounts: ['/'] } satisfies ZenFsConfig
const browserConfig={ mounts: { '/': {backend:IndexedDB,storeName:'profile'} }, readOnly: true, durableMounts: ['/'] } satisfies ZenFsConfig
// @ts-expect-error The old single-backend wrapper is not a native mount configuration.
const legacyConfig:ZenFsConfig={backend:Passthrough}
const logger:LogTapeConfig={
 sinks:{capture(record){const category:readonly string[]=record.category;void category}},
 loggers:[{category:['pluxel'],sinks:['capture'],lowestLevel:'trace'},{category:['logtape','meta'],lowestLevel:null}],
}
const host=await createEmbeddedHost({plugins:[],coreConfig:{logtape:logger,zenfs:{ mounts: { '/': {backend:InMemory} } }}})
const logging:RuntimeLogging=host.ctx.logging!
await logging.flush()
const io:FsPromises=await requireFs(host.ctx).directory('documents')
const bytes:Uint8Array=await io.readFile('value')
const text:string=await io.readFile('value','utf8')
void nodeConfig;void browserConfig;void legacyConfig;void bytes;void text
await host.close()
`

const fsConsumer = `
import assert from 'node:assert/strict'
import * as nativeFs from 'node:fs'
import { registerHooks } from 'node:module'
const hooks = registerHooks({ load(url, context, next) {
 assert.equal(/\\/node_modules\\/(?:@zenfs\\/|kerium\\/|utilium\\/|memium\\/)/.test(url), false, 'Filesystem must use its bundled patched implementation')
 return next(url, context)
} })
const { createHost, inlineSecret, plugin } = await import('@pluxel/host')
const { BasePlugin, Plugin } = await import('@pluxel/core')
const { __setPluginDefinition, PLUGIN_LOWERING_ABI_VERSION } = await import('@pluxel/core/toolchain')
const { InMemory, Passthrough, writeFileAtomic } = await import('@pluxel/core/fs')
const { requireFs } = await import('@pluxel/core/internal')
const views = new Map()
class Owner extends BasePlugin {
 async init() {
  assert.equal(typeof this.ctx.fs, 'function')
  assert.ok(this.ctx.state)
  views.set(this.ctx.pluginInfo.nodeAddress.definition.exportName, await this.ctx.fs())
 }
}
class First extends Owner {}
class Second extends Owner {}
for (const type of [First,Second]) {
 Plugin()(type)
 __setPluginDefinition(type,{abiVersion:PLUGIN_LOWERING_ABI_VERSION,kind:'plugin',definition:{entry:{kind:'package-root',packageName:'independent-service-consumer'},exportName:type.name}})
}
const first = await createHost({plugins:[plugin(First), plugin(Second)]})
const second = await createHost({plugins:[]})
assert.equal(first.ctx.logging,undefined)
assert.equal(second.ctx.logging,undefined)
let owned
try {
 await first.start()
 for (const type of [First,Second]) await first.startNode({definition:{entry:{kind:'package-root',packageName:'independent-service-consumer'},exportName:type.name},variant:'default'})
 owned = views.get('First')
 await writeFileAtomic(owned,'document','OWNER-A')
 assert.equal(await owned.readFile('document','utf8'),'OWNER-A')
 await assert.rejects(views.get('Second').readFile('document'),{code:'ENOENT'})
 await assert.rejects((await requireFs(second.ctx).directory('isolated')).readFile('document'),{code:'ENOENT'})
 await assert.rejects(requireFs(first.ctx).directory('memory',{durable:true}),{code:'ENOTSUP'})
} finally { await first.close();await second.close() }
await assert.rejects(owned.readFile('document'),{code:'EBADF'})
const prefix = new URL('./native-files/',import.meta.url).pathname
await nativeFs.promises.mkdir(prefix,{recursive:true})
let reads=0,writes=0
const shortened = {...nativeFs,promises:{...nativeFs.promises,async open(...args){
 const handle=await nativeFs.promises.open(...args)
 const read=handle.read.bind(handle),write=handle.write.bind(handle)
 handle.read=(buffer,offset,length,position)=>{reads++;return read(buffer,offset,Math.min(length,2),position)}
 handle.write=(buffer,offset,length,position)=>{writes++;return write(buffer,offset,Math.min(length,2),position)}
 return handle
}}}
let node = await createHost({plugins:[],coreConfig:{zenfs:{ mounts: { '/': {backend:Passthrough,fs:shortened,prefix} }, durableMounts: ['/'] }}})
try {
 const io=await requireFs(node.ctx).directory('documents',{durable:true,writable:true})
 await writeFileAtomic(io,'value','NEW-CONTENT')
 assert.equal(await nativeFs.promises.readFile(prefix+'/documents/value','utf8'),'NEW-CONTENT')
 assert.equal(await io.readFile('value','utf8'),'NEW-CONTENT')
 const handle=await io.open('value','r+')
 try {await handle.write(Uint8Array.of(88,89),0,2,3)} finally {await handle.close()}
 assert.equal(await io.readFile('value','utf8'),'NEWXYONTENT')
 await io.writeFile('value','')
 assert.equal(await nativeFs.promises.readFile(prefix+'/documents/value','utf8'),'')
 await io.writeFile('binary',Uint8Array.of(0,1,255))
 assert.deepEqual(Array.from(await io.readFile('binary')),[0,1,255])
 assert.ok(reads>1 && writes>1)
} finally {await node.close()}
node=await createHost({plugins:[],coreConfig:{zenfs:{ mounts: { '/': {backend:Passthrough,fs:nativeFs,prefix} }, readOnly: true, durableMounts: ['/'] }}})
try {
 const io=await requireFs(node.ctx).directory('documents')
 await assert.rejects(io.writeFile('binary','CHANGED'),{code:'EROFS'})
 await assert.rejects(io.readFile('missing'),{code:'ENOENT'})
 assert.deepEqual(Array.from(await io.readFile('binary')),[0,1,255])
} finally {await node.close()}
let created=false
const external = {...InMemory,name:'CustomMemory',create(options){created=true;return InMemory.create(options)}}
const custom = await createHost({plugins:[],coreConfig:{zenfs:{mounts:{'/':{backend:external,name:'native-custom'}}}}})
try {
 assert.equal(created,true)
 const io=await requireFs(custom.ctx).directory('custom')
 await io.writeFile('value','CUSTOM-BACKEND')
 assert.equal(await io.readFile('value','utf8'),'CUSTOM-BACKEND')
} finally {await custom.close()}
const records=[]
const events=[]
const capture=Object.assign(record=>records.push(record),{
 async drain(){events.push('drain')},
 async [Symbol.asyncDispose](){events.push('close')},
})
const logger={
 sinks:{capture},
 loggers:[{category:['pluxel'],sinks:['capture'],lowestLevel:'trace'},{category:['logtape','meta'],lowestLevel:null}],
}
assert.deepEqual(events,[])
const logged=await createHost({plugins:[],coreConfig:{logtape:logger}})
const logging=logged.ctx.logging
try {
 logged.ctx.logger.info('ISOLATED_CONFIG_NATIVE_SINK')
 await logging.flush()
 assert.ok(records.some(record=>record.rawMessage==='ISOLATED_CONFIG_NATIVE_SINK'))
 assert.deepEqual(events,['drain'])
} finally {await logged.close()}
assert.deepEqual(events,['drain','drain','close'])
assert.equal(logging.state,'disposed')
hooks.deregister()
console.log('ISOLATED_CORE_CONFIG_OK')
console.log('ISOLATED_FS_OK')
`

const consumer = `
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
const loads = []
const hooks = registerHooks({ load(url, context, next) { loads.push(url); return next(url, context) } })
const { VaultError } = await import('@pluxel/core/vault')
assert.equal(typeof VaultError, 'function')
assert.equal(loads.some(url => /age-encryption/.test(url)), false, 'credential contract import must not evaluate encryption backend')
const { Commands, commands } = await import('@pluxel/commands/pluxel')
const { createHost, inlineSecret, plugin } = await import('@pluxel/host')
const { Pg, definePgDatabase, pg } = await import('@pluxel/services/pg')
const { pglite } = await import('@pluxel/services/pg/pglite')
const { nodePostgres } = await import('@pluxel/services/pg/node-postgres')
const { sqlite, Sqlite, defineSqliteDatabase } = await import('@pluxel/services/sqlite')
const { libsql } = await import('@pluxel/services/sqlite/libsql')
const { d1 } = await import('@pluxel/services/sqlite/d1')
assert.equal(Pg.access, 'owner')
assert.equal(Sqlite.access, 'owner')
assert.equal(definePgDatabase({ schema: {} }).evolution, 'migrations')
assert.equal(defineSqliteDatabase({ schema: {} }).dialect, 'sqlite')
const { NodeModules, nodeModules } = await import('@pluxel/services/node')
const { Workers, workers, defineWorkerTask } = await import('@pluxel/services/workers')
const { createCoreContextHost, installOwnerViewService } = await import('@pluxel/core/host')
const { BasePlugin, Plugin } = await import('@pluxel/core')
const { __setPluginDefinition, PLUGIN_LOWERING_ABI_VERSION } = await import('@pluxel/core/toolchain')
const ownedVaults = new Map()
class Credentials extends BasePlugin { init() { ownedVaults.set(this.ctx.root, this.ctx.vault) } }
Plugin()(Credentials)
__setPluginDefinition(Credentials, {abiVersion:PLUGIN_LOWERING_ABI_VERSION,kind:'plugin',definition:{entry:{kind:'package-root',packageName:'independent-service-consumer'},exportName:'Credentials'}})
class OwnerService {}
const core = createCoreContextHost({ services: [installOwnerViewService(OwnerService, { createRoot: () => ({}), createView: (_, owner) => owner.name })] })
const coreRoot = core.createRoot()
assert.equal(core.createScope(coreRoot, 'isolated').service(OwnerService), 'isolated')
const first = await createHost({ plugins: [plugin(Credentials)], coreConfig: {vault:{backend:'encrypted'}}, services: [commands(), pg(nodePostgres()), sqlite(d1([]))] })
const second = await createHost({ plugins: [plugin(Credentials)], services: [pg(pglite()), sqlite(libsql({ directory: './data' }))] })
try {
 await first.start()
 await second.start()
 await first.startNode(Credentials.nodeAddress())
 await second.startNode(Credentials.nodeAddress())
 const owned = ownedVaults.get(first.ctx)
 const isolated = ownedVaults.get(second.ctx)
 assert.ok(owned)
 assert.ok(isolated)
 assert.notEqual(owned, isolated)
 assert.deepEqual(first.ctx.service(Commands).snapshot().descriptors, [])
 assert.equal(loads.some(url => ${UNSELECTED_SQL_LOAD_PATTERN}.test(url)), false, 'installed database services must load their drivers and ORM only on use')
 assert.equal(loads.some(url => ${UNSELECTED_BACKEND_LOAD_PATTERN}.test(url)), false, 'unselected log sinks, Management and Workbench backends must stay unloaded')
 assert.equal(loads.some(url => /age-encryption/.test(url)), false, 'host creation and owner credential access must leave encryption unloaded')
 {
  await using bindings = await createHost({
   plugins: [plugin(Credentials, { vault: { token: inlineSecret('deployed') } })],
   coreConfig: { vault: { backend: 'bindings' } },
  })
  await bindings.start()
  await bindings.startNode(Credentials.nodeAddress())
  const view = ownedVaults.get(bindings.ctx)
  const record = await view.kv().get('token')
  assert.deepEqual([record.value, record.source, record.writable], ['deployed', 'code', false])
  await assert.rejects(view.kv().set('token', 'changed'), { code: 'read_only' })
  const blob = view.blobs().open('blob')
  assert.equal(await blob.readBytes(), undefined)
  await assert.rejects(blob.writeText('changed'), { code: 'read_only' })
 }
 assert.equal(loads.some(url => /age-encryption/.test(url)), false, 'reading and closing deployment bindings must leave age unloaded')
 await owned.kv().set('token', 'private')
 assert.equal((await isolated.kv().get('token')).exists, false)
 assert.equal((await owned.kv().get('token')).value, 'private')
 await assert.rejects(owned.kv().set('invalid', undefined), error => error instanceof VaultError && error.code === 'invalid_format')
 assert.equal(loads.some(url => /age-encryption/.test(url)), true, 'opening encrypted storage loads age')
 assert.equal(loads.some(url => /@pluxel\\/runtime/.test(url) || ${UNSELECTED_SQL_LOAD_PATTERN}.test(url)), false)
} finally {
 const close = first.close()
 assert.equal(first.close(), close)
 await close
 await second.close()
 hooks.deregister()
}
await assert.rejects(() => createHost({ plugins: [], services: [workers()] }), { name: 'HostServicePlanError', code: 'missing_dependency' })
const artifacts = new URL('./artifacts/', import.meta.url)
await mkdir(artifacts)
await writeFile(new URL('node-installed.mjs', artifacts), 'export default value => value * 2')
const task = Reflect.apply(defineWorkerTask, undefined, [{ moduleUrl: import.meta.url, entry: './task.ts' }, 'node-installed'])
let workerResult
class WorkerProbe extends BasePlugin {
 async init() {
  assert.equal('attachSourceBinder' in this.ctx.service(NodeModules), false)
  workerResult = await this.ctx.service(Workers).run(task, 21)
 }
}
Plugin()(WorkerProbe)
__setPluginDefinition(WorkerProbe, {abiVersion:PLUGIN_LOWERING_ABI_VERSION,kind:'plugin',definition:{entry:{kind:'package-root',packageName:'independent-service-consumer'},exportName:'WorkerProbe'}})
const workerHost = await createHost({ plugins: [plugin(WorkerProbe, { autoStart: true })], services: [workers({ maxThreads: 1 }), nodeModules({ root: fileURLToPath(artifacts) })] })
try {
 assert.throws(() => workerHost.ctx.service(NodeModules), { code: 'context_service_access_denied' })
 assert.throws(() => workerHost.ctx.service(Workers), { code: 'context_service_access_denied' })
 await workerHost.start()
 assert.equal(workerResult, 42)
}
finally { await workerHost.close() }
console.log('ISOLATED_SERVICES_OK')
`
const typeConsumer = `
import { elysia } from '@pluxel/services/elysia'
const baseServices = [elysia(), commands(), nodeModules(), workers()]
void baseServices
import { createHost } from '@pluxel/host'
import { BasePlugin, type PluginContext } from '@pluxel/core'
import { Passthrough, type FsPromises, type ZenFsConfig } from '@pluxel/core/fs'
import { IndexedDB } from '@pluxel/core/fs/browser'
import * as nativeFs from 'node:fs'
const nativeConfig = { mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix: '/data' } }, readOnly: true, durableMounts: ['/'] } satisfies ZenFsConfig
const browserConfig = { mounts: { '/': { backend: IndexedDB, storeName: 'profile' } }, readOnly: true, durableMounts: ['/'] } satisfies ZenFsConfig
// @ts-expect-error The old single-backend wrapper is not a native mount configuration.
const legacyConfig: ZenFsConfig = { backend: Passthrough }
void nativeConfig; void browserConfig; void legacyConfig
import type { VaultStorage } from '@pluxel/core/vault'
import { nodeModules, NodeModules } from '@pluxel/services/node'
import { workers, Workers, defineWorkerTask } from '@pluxel/services/workers'
import { Commands, commands } from '@pluxel/commands/pluxel'
const first = await createHost({ plugins: [], services: [commands()] })
const second = await createHost({ plugins: [], services: [] })

const commandCatalog: Commands = first.ctx.service(Commands)
const missingCommands: Commands = second.ctx.service(Commands)
// @ts-expect-error The root does not expose a Plugin-owned credential namespace.
void first.ctx.vault
class Consumer extends BasePlugin {
 init() {
  const owned: VaultStorage = this.ctx.vault
  const ownerIo: Promise<FsPromises> = this.ctx.fs({ writable: true })
  void ownerIo
  void owned
 }
}
function ambient(ctx: PluginContext): VaultStorage { return ctx.vault }
const workerHost = await createHost({ plugins: [], services: [nodeModules({ root: '/artifacts' }), workers()] })
function runInPlugin(ctx: PluginContext): Promise<number> {
 // @ts-expect-error Plugin-visible Node views have no development source binding authority.
 ctx.service(NodeModules).attachSourceBinder(() => {})
 return ctx.service(Workers).run(defineWorkerTask<number, number>({ moduleUrl: import.meta.url, entry: './task.ts' }), 21)
}
// @ts-expect-error Workers is owner-only and unavailable on RootContext.
void workerHost.ctx.service(Workers)
// @ts-expect-error NodeModules is owner-only and unavailable on RootContext.
void workerHost.ctx.service(NodeModules)
await workerHost.close()
void runInPlugin; void Consumer; void ambient; void commandCatalog; void missingCommands
await first.close(); await second.close()
`

const optionalTypeConsumer = `
import { createTestHost, type TestHost } from '@pluxel/test'
const isolatedTestHost: TestHost = await createTestHost()
await isolatedTestHost.close()
const typedWorkbenchTestHost: TestHost<true> = await createTestHost({ workbench: true, services: baseServices })
void typedWorkbenchTestHost.workbench.open
await typedWorkbenchTestHost.close()
import { Workbench, workbench } from '@pluxel/workbench'
import { workbenchService } from '@pluxel/workbench/service'
import { WorkbenchHost, createWorkbenchArtifactHandler } from '@pluxel/workbench/server'
import { createWorkbenchRenderer } from '@pluxel/workbench/react'
import type { WorkbenchSessionApi } from '@pluxel/workbench/client'
import type * as ScriptContracts from '@pluxel/agent-sdk/host'
import { hostVite } from '@pluxel/host-vite'
import { servicesPreset } from '@pluxel/services/preset'
import { vitePreset, serviceSingletons } from '@pluxel/services/vite'
import { elysiaViteServer } from '@pluxel/services/elysia/vite'
import { nodeArtifacts } from '@pluxel/services/node/vite'
import { workbenchArtifacts } from '@pluxel/workbench/vite'
import { workbenchShellHttp } from '@pluxel/workbench/shell'
import { createWorkbenchShellHandler } from '@pluxel/workbench/shell'
import { definePluginRef } from '@pluxel/core'
const uiHost = await createHost({ plugins: [], services: [workbenchService()] })
const uiConsumerRef = definePluginRef<UiConsumer>()
const definition = workbench.define({
  owner: uiConsumerRef,
  moduleUrl: import.meta.url,
  entries: {
    guide: workbench.content({
      document: './guide.md', slots: { refresh: workbench.action({ label: 'Refresh' }) },
      placement: { kind: 'tab', label: 'Guide' },
    }),
  },
})
class UiConsumer extends BasePlugin { init() {
  this.ctx.service(Workbench).publish(definition, { guide: () => ({ actions: { refresh: () => {} } }) })
} }
const rootUi = uiHost.ctx.service(WorkbenchHost)
const serveUi = createWorkbenchArtifactHandler(uiHost.ctx)
const development = [serviceSingletons(), hostVite({ entry: './app.ts' }), elysiaViteServer(), nodeArtifacts(), workbenchArtifacts()]
const officialDevelopment = vitePreset({ entry: './app.ts', scripts: true })
void [servicesPreset, officialDevelopment]
void [UiConsumer, rootUi, serveUi, development, workbench, createWorkbenchRenderer, workbenchShellHttp, createWorkbenchShellHandler]
`

const optionalConsumer = `
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
const loads = []
const hook = registerHooks({ load(url, context, next) { loads.push(url); return next(url, context) } })
const { createTestHost } = await import('@pluxel/test')
const emptyTestHost = await createTestHost()
assert.equal(emptyTestHost.workbench, undefined)
assert.throws(() => emptyTestHost.commands.snapshot(), /host.commands requires commands/)
await emptyTestHost.close()
assert.equal(loads.some(url => /elysia/.test(url)), false, 'empty test host must not load HTTP')
assert.equal(loads.some(url => url.includes('/node_modules/@pluxel/commands/')), false, 'empty test host must not load Commands')
assert.equal(loads.some(url => ${UNSELECTED_BACKEND_LOAD_PATTERN}.test(url)), false, 'unselected log sinks, Management and Workbench backends must stay unloaded')
const { createHost } = await import('@pluxel/host')
const { Workbench } = await import('@pluxel/workbench')
const { createServiceRef, resolveContextService } = await import('@pluxel/core/internal')
const WorkbenchRef = createServiceRef(Workbench)
const { workbenchService } = await import('@pluxel/workbench/service')
const { workbenchShellHttp } = await import('@pluxel/workbench/shell')
const { elysia } = await import('@pluxel/services/elysia')
const { ElysiaRuntime } = await import('@pluxel/services/internal')
const { management } = await import('@pluxel/services/management')
const { managementAccess } = await import('@pluxel/services/management/access')
const { managementHttp } = await import('@pluxel/services/management/http')
const { createWorkbenchArtifactHandler, WorkbenchHost } = await import('@pluxel/workbench/server')
const transport = managementHttp({ bindings: (ctx) => ({ createWorkbench: (principal, invalidate) => ctx.service(WorkbenchHost).createSession(principal, invalidate), artifacts: createWorkbenchArtifactHandler(ctx) }) })
const host = await createHost({ plugins: [], services: [elysia(), management({ workbench: true }), managementAccess(), workbenchService(), { ...transport, requires: { ...transport.requires, workbench: WorkbenchHost } }, workbenchShellHttp({ uiBasePath: '/admin' })] })
const server = resolveContextService(host.ctx, ElysiaRuntime)
const page = await server.fetch(new Request('http://host.test/admin', { headers: { accept: 'text/html' } }))
assert.equal(page.status, 200)
const html = await page.text()
const entry = /<script[^>]* type="module"[^>]* src="([^"]+)"/.exec(html)?.[1]
assert.ok(entry)
const asset = await server.fetch(new Request('http://host.test' + entry))
assert.equal(asset.status, 200)
assert.ok((await asset.text()).length > 0)
assert.equal((await server.fetch(new Request('http://host.test/api/missing'))).status, 404)
assert.throws(() => host.ctx.service(WorkbenchRef), { code: 'context_service_access_denied' })
assert.throws(() => host.ctx.service(Workbench), { code: 'context_service_access_denied' })
{
 using session = host.ctx.service(WorkbenchHost).createSession({ provider: 'local', subject: 'installed-test' }, () => {})
 const layout = session.target.layoutDto({ target: null })
 assert.equal(layout.revision, 0)
 assert.deepEqual(layout.entries, [])
}
await host.close()
assert.equal(loads.some(url => /@pluxel[+/]runtime|pglite|\\/pg\\//.test(url)), false)
hook.deregister()
const workbenchTestHost = await createTestHost({ workbench: true, services: [elysia()] })
assert.equal(typeof workbenchTestHost.workbench.open, 'function')
await workbenchTestHost.close()
console.log('ISOLATED_WORKBENCH_OK')
`

const bareConsoleConsumer = `
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
const hook = registerHooks({ load(url, context, next) {
 if (${UNSELECTED_BACKEND_LOAD_PATTERN}.test(url) || ${BARE_CONSOLE_SERVICE_LOAD_PATTERN}.test(url)) {
  throw new Error('Bare development console loaded an optional service: ' + url)
 }
 return next(url, context)
} })
const { createHost } = await import('@pluxel/host')
const { createScriptScope } = await import('@pluxel/host/internal/agent/runtime')
const host = await createHost({ plugins: [] })
await host.start()
const scope = createScriptScope({ ctx: host.ctx })
try {
 assert.equal(typeof scope.sdk.ctx.logger.info, 'function')
 assert.equal(typeof host.ctx.logger.info, 'function')
 const page = await scope.sdk.plugins.list()
 assert.deepEqual(page.nodes, [])
 assert.equal(page.nextCursor, null)
 assert.equal(typeof page.catalogRevision, 'number')
 assert.equal(typeof page.policyRevision, 'number')
 const missing = { definition: { entry: { kind: 'package-root', packageName: '@test/missing' }, exportName: 'Missing' }, variant: 'default' }
 await assert.rejects(scope.sdk.plugin(missing).config.get(), { name: 'ScriptError', code: 'node_unavailable' })
} finally {
 await scope.dispose()
 await host.close()
 hook.deregister()
}
console.log('ISOLATED_BARE_CONSOLE_OK')
`

const headlessManagementConsumer = `
import { management } from '@pluxel/services/management'
import { managementHttp } from '@pluxel/services/management/http'
import { managementAccess } from '@pluxel/services/management/access'
import * as managementSession from '@pluxel/services/management/session'
import { createHost as createManagementHost } from '@pluxel/host'
import { servicesPreset } from '@pluxel/services/preset'
const headlessHost = await createManagementHost({ plugins: [], services: await servicesPreset({ root: process.cwd(), mode: 'test', env: {}, bindings: {} }, { workbench: false }) })
await headlessHost.close()
void [management, managementHttp, managementAccess, managementSession]
console.log('ISOLATED_MANAGEMENT_OK')
`

const headlessManagementTypes = `
import type { RuntimeSessionRoot, RuntimeSessionClient } from '@pluxel/services/management/session'
export type HeadlessSession = RuntimeSessionRoot
export type HeadlessClient = RuntimeSessionClient
`

const explicitServicesConsumer = `
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
const loads = []
const hook = registerHooks({ load(url, context, next) { loads.push(url); return next(url, context) } })
const { createHost } = await import('@pluxel/host')
const [{ elysia }, { commands }, { nodeModules }, { workers }] = await Promise.all([
 import('@pluxel/services/elysia'), import('@pluxel/commands/pluxel'), import('@pluxel/services/node'), import('@pluxel/services/workers'),
])
const { ElysiaRuntime } = await import('@pluxel/services/internal')
const explicitHost = await createHost({ plugins: [], services: [elysia(), commands(), nodeModules(), workers()] })
try {
 const response = await explicitHost.ctx.service(ElysiaRuntime).fetch(new Request('http://local.test/missing'))
 assert.equal(response.status, 404)
 await response.body?.cancel()
 assert.equal(loads.some(url => ${UNSELECTED_BACKEND_LOAD_PATTERN}.test(url)), false, 'unselected log sinks, Management and Workbench backends must stay unloaded')
} finally { await explicitHost.close(); hook.deregister() }
console.log('ISOLATED_EXPLICIT_SERVICES_OK')
`

const nodeTestConsumer = `
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { writeFile, access } from 'node:fs/promises'
const hook = registerHooks({ load(url, context, next) {
 if (/@pluxel[+/]host-vite/.test(url)) throw new Error('Node test compiler loaded development host: ' + url)
 return next(url, context)
} })
const { createTestHost } = await import('@pluxel/test')
const { BasePlugin, Plugin } = await import('@pluxel/core')
const { __setPluginDefinition, PLUGIN_LOWERING_ABI_VERSION } = await import('@pluxel/core/toolchain')
const { nodeModules, NodeModules, defineNodeModule } = await import('@pluxel/services/node')
const { workers, Workers, defineWorkerTask } = await import('@pluxel/services/workers')
await writeFile(new URL('./test-task.ts', import.meta.url), 'export default (value: number): number => value * 2')
let artifact
class Owner extends BasePlugin {
 async runTask() {
  return this.ctx.service(Workers).run(defineWorkerTask({ moduleUrl: import.meta.url, entry: './test-task.ts' }), 21)
 }
 async inspectArtifact() {
  await this.ctx.service(NodeModules).use(defineNodeModule({ moduleUrl: import.meta.url, entry: './test-task.ts' }), url => { artifact = url })
 }
}
Plugin()(Owner)
__setPluginDefinition(Owner, {
 abiVersion: PLUGIN_LOWERING_ABI_VERSION, kind: 'plugin',
 definition: { entry: { kind: 'package-root', packageName: 'independent-service-consumer' }, exportName: 'Owner' },
})
const host = await createTestHost({ services: [nodeModules(), workers()] })
try {
 const owner = await host.start(Owner)
 assert.equal(await owner.runTask(), 42)
 await owner.inspectArtifact()
 await access(artifact)
} finally { await host.close(); hook.deregister() }
await assert.rejects(access(artifact), { code: 'ENOENT' })
console.log('ISOLATED_NODE_TEST_OK')
`
