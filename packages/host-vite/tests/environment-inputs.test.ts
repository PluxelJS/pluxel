import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { createProjectScriptChecker } from '@pluxel/rolldown/scripts'
import { createHostVitePipeline } from '@pluxel/rolldown/internal/vite'
import { createServer } from 'vite'
import { expect, it, vi } from 'vitest'
import {
	captureHostEvaluatedInputsSnapshot,
	collectHostEvaluatedInputs,
	collectHostEvaluatedInputsForRoots,
	getHostModuleRunner,
	hostEnvironment,
	HOST_VITE_ENVIRONMENT,
	importHostModule,
	invalidateHostModule,
	invalidateHostModuleGraphFiles,
} from '../src/environment'
import { invalidateHostChangedModules } from '../src/invalidation'
import { hostViteSingletons } from '../src/singletons'

it('checks console scripts with their Host configuration and rejects browser declaration inputs for lowered source', async () => {
	const directory = await realpath(await mkdtemp(resolve(tmpdir(), 'pluxel-project-inputs-')))
	const web = resolve(directory, 'host/web')
	const plugin = resolve(directory, 'plugins/audit')
	const source = resolve(plugin, 'src/index.ts')
	const browserEntry = resolve(web, 'probe.ts')
	const consoleEntry = resolve(web, 'dev/probe.ts')
	const original = `import {BasePlugin,Plugin} from '@pluxel/core'
@Plugin()
export class AuditPlugin extends BasePlugin {
  private readonly history: string[] = []
  record(message: string): void { this.history.push(message) }
}
`
	await Promise.all(
		['host/web/dev', 'plugins/audit/src', 'plugins/audit/dist', 'node_modules/@example'].map(
			(path) => mkdir(resolve(directory, path), { recursive: true }),
		),
	)
	for (const [name, from] of [
		['@pluxel/core', '../node_modules/@pluxel/core'],
		['@types/node', '../../../node_modules/@types/node'],
	]) {
		const target = resolve(directory, 'node_modules', name)
		await mkdir(dirname(target), { recursive: true })
		await symlink(await realpath(resolve(import.meta.dirname, from)), target, 'dir')
	}
	await symlink(plugin, resolve(directory, 'node_modules/@example/audit-plugin'), 'dir')
	await Promise.all([
		writeFile(
			resolve(directory, 'host/tsconfig.json'),
			JSON.stringify({
				compilerOptions: {
					target: 'ES2024',
					module: 'ESNext',
					moduleResolution: 'bundler',
					lib: ['ES2024'],
					types: ['node'],
					typeRoots: [resolve(directory, 'node_modules/@types')],
					customConditions: ['@pluxel/hmr'],
					experimentalDecorators: true,
					strict: true,
					skipLibCheck: true,
					noEmit: true,
				},
			}),
		),
		writeFile(
			resolve(web, 'tsconfig.json'),
			JSON.stringify({
				extends: '../tsconfig.json',
				compilerOptions: { customConditions: [], experimentalDecorators: false, types: [] },
			}),
		),
		writeFile(
			resolve(web, 'dev/tsconfig.json'),
			JSON.stringify({ extends: '../../tsconfig.json', include: ['**/*.ts'] }),
		),
		writeFile(
			resolve(plugin, 'package.json'),
			JSON.stringify({
				name: '@example/audit-plugin',
				type: 'module',
				exports: { '.': { '@pluxel/hmr': './src/index.ts', default: './dist/index.mjs' } },
			}),
		),
		writeFile(source, original),
		writeFile(resolve(plugin, 'dist/index.mjs'), 'export class AuditPlugin {}\n'),
		writeFile(
			resolve(plugin, 'dist/index.d.mts'),
			"import {BasePlugin} from '@pluxel/core'; export declare class AuditPlugin extends BasePlugin {record(message:string):void}\n",
		),
		writeFile(browserEntry, "export {AuditPlugin} from '@example/audit-plugin'\n"),
		writeFile(consoleEntry, "export {AuditPlugin} from '@example/audit-plugin'\n"),
	])
	const pipeline = createHostVitePipeline({
		root: web,
		environment: HOST_VITE_ENVIRONMENT,
	})
	const server = await createServer({
		root: web,
		configFile: false,
		logLevel: 'silent',
		server: { middlewareMode: true, watch: null },
		plugins: [hostEnvironment(), hostViteSingletons(), ...pipeline.plugins],
	})
	try {
		const checkProjectScript = createProjectScriptChecker()
		const browserChecked = await checkProjectScript({ file: browserEntry })
		expect(browserChecked.usesControl).toBe(false)
		const browserExports = await importHostModule(server, browserEntry)
		const browserInputs = collectHostEvaluatedInputs(server, browserEntry)
		expect(browserInputs.get(source)).toBe(original)
		expect(browserChecked.inputs.get(source)).toBeUndefined()
		expect(browserChecked.inputs.has(resolve(plugin, 'dist/index.d.mts'))).toBe(true)
		// The unchanged source guard rejects this real checker/runtime resolution mismatch.
		expect(
			[...browserInputs].filter(([path, content]) => browserChecked.inputs.get(path) !== content),
		).toEqual([[source, original]])
		const consoleChecked = await checkProjectScript({ file: consoleEntry })
		expect(consoleChecked.usesControl).toBe(false)
		const consoleExports = await importHostModule(server, consoleEntry)
		expect(consoleExports.AuditPlugin).toBe(browserExports.AuditPlugin)
		expect(consoleChecked.inputs.get(source)).toBe(original)
		for (const [path, content] of collectHostEvaluatedInputs(server, consoleEntry))
			expect(consoleChecked.inputs.get(path)).toBe(content)
	} finally {
		await server.close()
		await rm(directory, { recursive: true, force: true })
	}
})

it('caches evaluated sourcemap inputs per immutable node.meta and visits shared roots once', async () => {
	const directory = await realpath(await mkdtemp(resolve(tmpdir(), 'pluxel-eval-cache-')))
	const shared = resolve(directory, 'shared.ts')
	const rootA = resolve(directory, 'root-a.ts')
	const rootB = resolve(directory, 'root-b.ts')
	const sharedV1 = 'export const value: number = 1\n'
	const sharedV2 = 'export const value: number = 2\n'
	await Promise.all([
		writeFile(resolve(directory, 'package.json'), JSON.stringify({ type: 'module' })),
		writeFile(shared, sharedV1),
		writeFile(rootA, "export { value } from './shared.ts'\n"),
		writeFile(rootB, "export { value } from './shared.ts'\n"),
	])
	const server = await createServer({
		root: directory,
		configFile: false,
		logLevel: 'silent',
		server: { middlewareMode: true, watch: null },
		plugins: [hostEnvironment(), hostViteSingletons()],
	})
	try {
		await importHostModule(server, rootA)
		await importHostModule(server, rootB)
		const runner = getHostModuleRunner(server)
		const sourceMapSpy = vi.spyOn(runner.evaluatedModules, 'getModuleSourceMapById')

		// First multi-root collection decodes each module (rootA, shared, rootB) once.
		const first = collectHostEvaluatedInputsForRoots(server, [rootA, rootB])
		expect(first.get(shared)).toBe(sharedV1)
		expect(first.get(rootA)).toBe("export { value } from './shared.ts'\n")
		expect(first.get(rootB)).toBe("export { value } from './shared.ts'\n")
		expect(sourceMapSpy).toHaveBeenCalledTimes(3)

		// Second collection hits WeakMap cache keyed by immutable node.meta: zero sourcemap decodes.
		sourceMapSpy.mockClear()
		const second = collectHostEvaluatedInputsForRoots(server, [rootA, rootB])
		expect(second.get(shared)).toBe(sharedV1)
		expect(sourceMapSpy).not.toHaveBeenCalled()

		// Missing root still fails validation.
		expect(() =>
			collectHostEvaluatedInputsForRoots(server, [rootA, resolve(directory, 'missing.ts')]),
		).toThrow('Script entry has no evaluated source input')

		// Re-evaluating shared.ts replaces node.meta and invalidates only the changed module's cache.
		await writeFile(shared, sharedV2)
		invalidateHostModuleGraphFiles(server, [shared])
		invalidateHostModule(server, shared)
		await importHostModule(server, rootA)
		await importHostModule(server, rootB)
		sourceMapSpy.mockClear()
		const third = collectHostEvaluatedInputsForRoots(server, [rootA, rootB])
		expect(third.get(shared)).toBe(sharedV2)
		expect(sourceMapSpy).toHaveBeenCalledTimes(3)

		// Lazy control snapshots pin immutable metadata synchronously without decoding sourcemaps,
		// and survive subsequent module invalidation.
		await writeFile(shared, sharedV1)
		invalidateHostModuleGraphFiles(server, [shared])
		invalidateHostModule(server, shared)
		await importHostModule(server, rootA)
		sourceMapSpy.mockClear()
		const snapshot = captureHostEvaluatedInputsSnapshot(server, [rootA])
		expect(sourceMapSpy).not.toHaveBeenCalled()
		invalidateHostModuleGraphFiles(server, [shared])
		invalidateHostModule(server, shared)
		await writeFile(shared, sharedV2)
		expect(snapshot.read().get(shared)).toBe(sharedV1)
		expect(sourceMapSpy).not.toHaveBeenCalled()
	} finally {
		await server.close()
		await rm(directory, { recursive: true, force: true })
	}
})

it('keeps Vite packageCache warm on normal code updates and clears it on manifest/create changes', async () => {
	const directory = await realpath(await mkdtemp(resolve(tmpdir(), 'pluxel-targeted-inval-')))
	const entry = resolve(directory, 'entry.ts')
	await Promise.all([
		writeFile(resolve(directory, 'package.json'), JSON.stringify({ type: 'module' })),
		writeFile(entry, 'export const version = 1\n'),
	])
	const server = await createServer({
		root: directory,
		configFile: false,
		logLevel: 'silent',
		server: { middlewareMode: true, watch: null },
		plugins: [hostEnvironment(), hostViteSingletons()],
	})
	try {
		await importHostModule(server, entry)
		const packageCache = (server.config as unknown as { packageCache?: Map<string, unknown> })
			.packageCache
		expect(packageCache).toBeDefined()
		const clearSpy = vi.spyOn(packageCache!, 'clear')

		// Normal code update keeps packageCache warm.
		invalidateHostChangedModules({
			server,
			changes: [{ file: entry, type: 'update', allowMissing: false }],
			applicationFiles: new Set([entry]),
			recoverMissingImports: false,
		})
		expect(clearSpy).not.toHaveBeenCalled()

		// Create / manifest / recovery change clears packageCache completely.
		invalidateHostChangedModules({
			server,
			changes: [{ file: resolve(directory, 'package.json'), type: 'update', allowMissing: true }],
			applicationFiles: new Set([entry]),
			recoverMissingImports: false,
		})
		expect(clearSpy).toHaveBeenCalledOnce()
	} finally {
		await server.close()
		await rm(directory, { recursive: true, force: true })
	}
})
