import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { findPackageJSON } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { TsdownPlugin } from 'vite-plus/pack'
import {
	createPluginTransformOptions,
	isRedundantDecoratorConflictLog,
} from '../tsdown/input-options'
import { resolveTsconfigDecoratorOptions } from '../typescript/tsconfig'
import { emitNativeDeclarations } from '../typescript/emit-declarations'
import type { CommandSdkMember } from './sdk-types'

const exec = promisify(execFile)
const DEFAULT_EVALUATION_TIMEOUT_MS = 15_000

export type CommandSdkOptions = Readonly<{
	/** Module exporting a static command API. It is evaluated during the build to produce the manifest. */
	entry: string
	/** Export of the contract module to publish. @defaultValue 'default' */
	exportName?: string
}>

/** Emit independent commands.d.mts and commands.json assets from an explicit static API module. */
export function createCommandSdkPlugin(
	options: CommandSdkOptions & { root: string; evaluationTimeoutMs?: number },
): TsdownPlugin {
	if (typeof options.entry !== 'string' || !options.entry.trim())
		throw new TypeError('Command SDK entry must name a static TypeScript module')
	const exportName = options.exportName === undefined ? 'default' : options.exportName
	if (typeof exportName !== 'string' || !exportName.trim())
		throw new TypeError('Command SDK exportName must be a non-empty export name')
	const evaluationTimeoutMs = options.evaluationTimeoutMs ?? DEFAULT_EVALUATION_TIMEOUT_MS
	const root = resolve(options.root)
	const modulePath = resolve(root, options.entry)
	let tsconfig: string | false | undefined
	let generation: ReturnType<typeof generateCommandSdk> | undefined
	return {
		name: 'pluxel:command-sdk',
		tsdownConfigResolved(config) {
			tsconfig =
				typeof config.tsconfig === 'string' ? resolve(root, config.tsconfig) : config.tsconfig
		},
		buildStart() {
			generation = undefined
			this.addWatchFile(modulePath)
		},
		generateBundle: {
			order: 'pre',
			async handler(_output, bundle) {
				if (Object.hasOwn(bundle, 'commands.d.mts') || Object.hasOwn(bundle, 'commands.json'))
					this.error(
						'[pluxel:command-sdk] Build output already owns commands.d.mts or commands.json',
					)
				generation ??= generateCommandSdk(
					root,
					modulePath,
					exportName,
					tsconfig,
					evaluationTimeoutMs,
				)
				const sdk = await generation
				for (const file of sdk.files) this.addWatchFile(file)
				this.emitFile({ type: 'asset', fileName: 'commands.d.mts', source: sdk.declarations })
				this.emitFile({ type: 'asset', fileName: 'commands.json', source: sdk.manifest })
			},
		},
	}
}

async function generateCommandSdk(
	root: string,
	modulePath: string,
	exportName: string,
	tsconfig: string | false | undefined,
	evaluationTimeoutMs: number,
) {
	const temporary = await mkdtemp(resolve(tmpdir(), 'pluxel-command-sdk-'))
	try {
		const projectRoot = await realpath(root)
		const entry = await realpath(modulePath)
		const probeName = '.' + basename(temporary)
		const { openCommandSdkProject } = await import('./sdk-types')
		using project = openCommandSdkProject({
			root: projectRoot,
			entry,
			exportName,
			tsconfig,
			probeName,
		})
		const { manifest, members, files } = await evaluateCommandManifest({
			root: projectRoot,
			entry,
			exportName,
			tsconfig: project.tsconfig,
			conditions: project.conditions,
			readSource: project.readSource,
			probeName,
			temporary,
			evaluationTimeoutMs,
		})
		const declarations = await emitCommandDeclarations(entry, temporary, project.render(members))
		return {
			declarations,
			manifest,
			files: new Set(
				[...files, ...project.files].filter((file) => !file.split(sep).includes('node_modules')),
			),
		}
	} catch (cause) {
		const message = cause instanceof Error ? cause.message : String(cause)
		throw new Error(`[pluxel:command-sdk] ${modulePath}#${exportName}: ${message}`, { cause })
	} finally {
		await rm(temporary, { recursive: true, force: true })
	}
}

async function evaluateCommandManifest(options: {
	root: string
	entry: string
	exportName: string
	tsconfig: string | false
	conditions: string[]
	readSource(file: string): string | undefined
	probeName: string
	temporary: string
	evaluationTimeoutMs: number
}): Promise<{ manifest: string; members: readonly CommandSdkMember[]; files: string[] }> {
	const virtual = resolve(dirname(options.entry), `${options.probeName}-evaluation.mts`)
	const manifestPath = resolve(options.temporary, 'commands.json')
	const source = `import { writeFile } from 'node:fs/promises'
import { createCommandManifest } from '@pluxel/commands/manifest'
import * as contract from ${JSON.stringify(options.entry)}
const manifest = await createCommandManifest(contract[${JSON.stringify(options.exportName)}])
await writeFile(process.argv[2], JSON.stringify(manifest, null, 2) + '\\n')
`
	const [{ rolldown }, { createSemanticsPlugin }, tsconfigDecorators] = await Promise.all([
		import('rolldown'),
		import('../compiler/semantics'),
		resolveTsconfigDecoratorOptions(options.root, options.tsconfig),
	])
	const bundle = await rolldown({
		cwd: options.root,
		input: virtual,
		platform: 'node',
		tsconfig: options.tsconfig,
		resolve: { conditionNames: [...options.conditions, 'node', 'import', 'default'] },
		transform: createPluginTransformOptions({
			emitDecoratorMetadata: tsconfigDecorators.emitDecoratorMetadata,
		}),
		onLog(level, log, handler) {
			if (
				isRedundantDecoratorConflictLog(
					level,
					log,
					tsconfigDecorators,
					tsconfigDecorators.emitDecoratorMetadata,
				)
			) {
				return
			}
			handler(log.code === 'UNRESOLVED_IMPORT' ? 'error' : level, log)
		},
		plugins: [
			{
				name: 'pluxel:command-sdk-contract',
				resolveId(id) {
					return id === virtual ? virtual : undefined
				},
				load(id) {
					return id === virtual ? source : options.readSource(id)
				},
			},
			createSemanticsPlugin({ root: options.root }).plugin,
		],
	})
	try {
		const evaluationFile = resolve(options.temporary, 'evaluate.mjs')
		await bundle.write({
			file: evaluationFile,
			format: 'esm',
			codeSplitting: false,
			banner:
				`import { createRequire as __pluxelSdkCreateRequire } from 'node:module';\n` +
				`const require = __pluxelSdkCreateRequire(${JSON.stringify(pathToFileURL(options.entry).href)});`,
		})
		try {
			await exec(process.execPath, [evaluationFile, manifestPath], {
				cwd: options.root,
				timeout: options.evaluationTimeoutMs,
				killSignal: 'SIGKILL',
			})
		} catch (error) {
			if (error.killed && error.signal === 'SIGKILL') {
				const duration =
					options.evaluationTimeoutMs % 1000 === 0
						? `${options.evaluationTimeoutMs / 1000}s`
						: `${options.evaluationTimeoutMs}ms`
				throw new Error(
					`Static contract evaluation timed out after ${duration}. The contract entry or its imports may have a pending side effect or an open handle.`,
					{ cause: error },
				)
			}
			throw new Error(
				`Static contract evaluation failed. The entry must only declare the API and its dependencies.\n${String(error.stderr || error.stdout || error.message).trim()}`,
				{ cause: error },
			)
		}
		const manifest = await readFile(manifestPath, 'utf8')
		const watchFiles = await bundle.watchFiles
		return {
			manifest,
			members: (JSON.parse(manifest) as { commands: readonly CommandSdkMember[] }).commands,
			files: watchFiles.filter((file) => file !== virtual),
		}
	} finally {
		await bundle.close()
	}
}

async function emitCommandDeclarations(
	entry: string,
	directory: string,
	source: string,
): Promise<string> {
	// Only Cap’n Web is present in this compilation. Unexpanded application types fail the build.
	const capnweb = findPackageJSON('capnweb', pathToFileURL(entry).href)
	if (!capnweb) throw new TypeError('Install capnweb in the build project')
	await mkdir(resolve(directory, 'node_modules'))
	await symlink(dirname(capnweb), resolve(directory, 'node_modules', 'capnweb'), 'junction')
	const project = resolve(directory, 'tsconfig.json')
	await Promise.all([
		writeFile(resolve(directory, 'commands.mts'), source),
		writeFile(
			project,
			JSON.stringify({
				files: ['commands.mts'],
				compilerOptions: {
					module: 'NodeNext',
					target: 'ESNext',
					types: [],
					strict: true,
					exactOptionalPropertyTypes: true,
					skipLibCheck: true,
					declaration: true,
					emitDeclarationOnly: true,
					noEmitOnError: true,
				},
			}),
		),
	])
	try {
		await emitNativeDeclarations(project, { cwd: directory })
	} catch (error) {
		throw new Error(
			`Native command SDK declaration emit failed:\n${String(error.stdout || error.stderr || error.message).trim()}`,
			{ cause: error },
		)
	}
	return readFile(resolve(directory, 'commands.d.mts'), 'utf8')
}
