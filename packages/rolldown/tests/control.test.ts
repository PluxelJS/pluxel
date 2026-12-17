import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { build as pack, type TsdownPlugin } from 'vite-plus/pack'
import { API } from 'typescript/unstable/sync'
import { pluginDefinitionIndexKey } from '@pluxel/core'
import { generatePluginControl } from '../src/control/generate-plugin'
import { openControl } from '../src/control/inspection'
import { controlPlugin } from '../src/control/plugin'
import {
	parseControlCatalog,
	parsePluginControlDependencies,
	parsePluginControlManifest,
	verifyPluginControlMaterial,
} from '../src/control/manifest'
import { createSemanticsPlugin } from '../src/compiler/semantics'
import { configSchemaPlugin } from '../src/compiler/config-schema'

const run = promisify(execFile)
const fixtures: string[] = []
const root = resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)

afterEach(async () => {
	await Promise.all(
		fixtures.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
	)
})

function checkTypeScriptProject(cwd: string, projectFile: string, checkedFile: string): void {
	const checker = new API({ cwd })
	try {
		using snapshot = checker.updateSnapshot({ openProjects: [projectFile] })
		const program = snapshot.getProject(projectFile)!.program
		const diagnostics = [
			...program.getSyntacticDiagnostics(checkedFile),
			...program.getSemanticDiagnostics(checkedFile),
		]
		expect(diagnostics).toEqual([])
	} finally {
		checker.close()
	}
}

async function writeMinimalCoreStub(directory: string): Promise<void> {
	const coreDir = resolve(directory, 'node_modules/@pluxel/core')
	await mkdir(resolve(coreDir, 'internal'), { recursive: true })
	await writeFile(
		resolve(coreDir, 'package.json'),
		JSON.stringify({
			name: '@pluxel/core',
			version: '1.1.0',
			type: 'module',
			exports: {
				'.': { types: './index.d.mts', default: './index.mjs' },
				'./toolchain': './toolchain.mjs',
				'./internal/control-reference': './internal/control-reference.mjs',
			},
		}),
	)
	await writeFile(
		resolve(coreDir, 'toolchain.mjs'),
		'export function __setPluginDefinition(target) { return target }\n',
	)
	await writeFile(
		resolve(coreDir, 'index.mjs'),
		"export const PLUXEL_SPEC = Symbol.for('pluxel.spec')\nexport const SERVICE_ACCESS = Symbol.for('pluxel.serviceAccess')\nexport class BasePlugin {}\nexport class PluginPart {}\nexport function Plugin() { return () => {} }\nexport function definePluginRef() { return {} }\n",
	)
	await writeFile(
		resolve(coreDir, 'index.d.mts'),
		`export declare const PLUXEL_SPEC: unique symbol
export declare const SERVICE_ACCESS: unique symbol
export type ServiceAccess = 'all' | 'owner' | 'root'
export interface StandardSchemaV1<Input = unknown, Output = Input> {
 readonly '~standard': {
  readonly version: 1
  readonly vendor: string
  readonly validate: (value: unknown) => unknown
  readonly types?: { readonly input: Input; readonly output: Output }
 }
}
export interface PluginInitContext {
 optional<T>(ref: { readonly type?: T }): T | undefined
 attachTo<T>(ref: { readonly type?: T }, fn: () => void): void
}
export declare class BasePlugin {
 protected init(init: PluginInitContext): void
 protected readonly $use: {
  config<T extends StandardSchemaV1>(schema: T): NonNullable<T['~standard']['types']>['output']
  part<T extends object>(part: abstract new (...args: never[]) => T): T
 }
}
export declare class PluginPart<Owner extends BasePlugin = BasePlugin> extends BasePlugin {
 protected readonly parent: Owner
}
export declare function Plugin(options?: { provides?: unknown; displayName?: string; startTimeoutMs?: number }): ClassDecorator
export declare function definePluginRef<T>(): { readonly type?: T }
export interface ServiceDefinition<T extends object = object, Access extends ServiceAccess = ServiceAccess> {
 readonly __type?: T
 readonly __access?: Access
}
export interface PluginDescriptor<
 I = Record<string, unknown>,
 O extends object = Record<string, unknown>,
 S extends object = object,
 Forkable extends boolean = boolean,
> {
 readonly definitionAddress: () => unknown
 readonly nodeAddress: () => unknown
 readonly __types?: { input: I; output: O; instance: S; forkable: Forkable }
}
`,
	)
	await symlink(
		resolve(root, '../core/dist/internal/control-reference.mjs'),
		resolve(coreDir, 'internal/control-reference.mjs'),
	)
}

async function minimalFixture(
	options: {
		deps?: readonly string[]
		types?: readonly string[]
		realCore?: boolean
		extraCompilerOptions?: Record<string, unknown>
	} = {},
) {
	const directory = await mkdtemp(resolve(tmpdir(), 'pluxel-control-min-'))
	fixtures.push(directory)
	if (options.realCore) {
		for (const name of options.deps ?? ['@pluxel/core']) {
			const dependency = resolve(directory, 'node_modules', name)
			await mkdir(dirname(dependency), { recursive: true })
			await symlink(resolve(root, 'node_modules', name), dependency, 'dir')
		}
	} else {
		await writeMinimalCoreStub(directory)
		for (const name of options.deps ?? []) {
			if (name === '@pluxel/core') continue
			const dependency = resolve(directory, 'node_modules', name)
			await mkdir(dirname(dependency), { recursive: true })
			await symlink(resolve(root, 'node_modules', name), dependency, 'dir')
		}
	}
	await writeFile(
		resolve(directory, 'tsconfig.json'),
		JSON.stringify({
			compilerOptions: {
				target: 'ES2023',
				module: 'ESNext',
				moduleResolution: 'bundler',
				strict: true,
				strictNullChecks: true,
				skipLibCheck: true,
				resolveJsonModule: true,
				experimentalDecorators: true,
				customConditions: ['@pluxel/hmr'],
				types: options.types ?? [],
				...options.extraCompilerOptions,
			},
			include: ['*.ts'],
		}),
	)
	await writeFile(
		resolve(directory, 'counter.ts'),
		`import { BasePlugin, Plugin } from '@pluxel/core'
@Plugin()
export class Counter extends BasePlugin {
 private brand = 0
 self(): this { this.brand++; return this }
}
`,
	)
	return directory
}

async function valibotFixture() {
	const directory = await minimalFixture({
		realCore: true,
		deps: ['@pluxel/core', '@pluxel/host', '@pluxel/agent-sdk', '@types/node', 'valibot'],
		types: ['node'],
	})
	await writeFile(
		resolve(directory, 'payload.ts'),
		'export interface Payload { readonly id: string }\n',
	)
	await writeFile(
		resolve(directory, 'ambient.d.ts'),
		'/// <reference path="./detail.d.ts" />\ndeclare global { interface ControlAmbient extends ControlAmbientDetail { label:string } }\nexport {}\n',
	)
	await writeFile(
		resolve(directory, 'detail.d.ts'),
		'declare global { interface ControlAmbientDetail { rank:number } }\nexport {}\n',
	)
	await writeFile(
		resolve(directory, 'part.ts'),
		`import { PLUXEL_SPEC, PluginPart } from '@pluxel/core'
import * as v from 'valibot'
import type { Counter } from './counter.ts'
export class CounterPart extends PluginPart<Counter> {
 static readonly [PLUXEL_SPEC] = { config: v.object({enabled:v.optional(v.boolean(),true)}) }
 private readonly config = this.$use.config(CounterPart[PLUXEL_SPEC].config)
 owner(): Counter { return this.parent }
 enabled(): boolean { return this.config.enabled }
}`,
	)
	await writeFile(
		resolve(directory, 'counter.ts'),
		`import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
import * as v from 'valibot'
import { CounterPart } from './part.ts'
import type { Payload } from './payload.ts'
throw new Error('control generation must never evaluate implementation')
/** The default is declared here, including an escaped terminator in a string. */
const DEFAULT_COUNT = 2
const CounterConfig = v.object({count:v.optional(v.pipe(v.number(),v.minValue(0)),DEFAULT_COUNT),note:v.optional(v.string(),'*/')})
export abstract class BusinessBase extends BasePlugin { inherited<T>(value:T):T { return value } }
export class NativeHandle { #brand=0; read():number {return this.#brand} }
@Plugin({ provides: BusinessBase })
export class Counter extends BusinessBase {
 static readonly [PLUXEL_SPEC] = { config: CounterConfig, parts: { part: CounterPart } }
 private brand = 0
 private readonly config = this.$use.config(CounterConfig)
 readonly part = this.$use.part(CounterPart)
 same(other:Counter):Counter { this.brand++; return other }
 handle():NativeHandle {return new NativeHandle()}
 self():this { return this }
 payload(value:Payload):Payload { return value }
	 /** Example: import("./documentation-only.js") does not resolve or execute. */
	 ambient(value:ControlAmbient):ControlAmbient { return value }
 overload(value:number):number
 overload(value:string):string
 overload(value:number|string):number|string { return value }
 generic<T extends {id:string}>(value:T):T { return value }
}
`,
	)
	return directory
}

const STANDARD_SCHEMA_HELPER = `const schema = <Input, Output = Input>() => ({
 '~standard': {
  version: 1 as const,
  vendor: 'test',
  validate: (value: unknown) => ({ value: value as Output }),
  types: {} as { input: Input; output: Output },
 },
})\n`

const definition = {
	entry: { kind: 'source-entry' as const, sourceSpace: 'app', path: 'counter.ts' },
	exportName: 'Counter',
}

async function externalTypesFixture() {
	const directory = await minimalFixture()
	const external = resolve(directory, 'node_modules/control-test-sdk')
	await mkdir(external, { recursive: true })
	await writeFile(
		resolve(external, 'package.json'),
		JSON.stringify({ name: 'control-test-sdk', types: 'index.d.ts' }),
	)
	const counter = resolve(directory, 'counter.ts')
	const source = await readFile(counter, 'utf8')
	await writeFile(
		counter,
		"import type {OptionalSdk} from 'control-test-sdk'\n" +
			source.replace(
				'self(): this',
				'optional(value:OptionalSdk):OptionalSdk{return value}\n self(): this',
			),
	)
	return {
		directory,
		declaration: resolve(external, 'index.d.ts'),
		generate: () =>
			generatePluginControl({
				root: directory,
				definitions: [{ moduleId: counter, className: 'Counter', definition }],
			}),
	}
}

describe('Plugin control compiler', () => {
	it('keeps inferred type-star contracts in their producer across downstream re-exports', async () => {
		const directory = await minimalFixture()
		const producer = await mkdtemp(resolve(tmpdir(), 'pluxel-control-producer-'))
		fixtures.push(producer)
		const consumer = resolve(directory, 'node_modules/control-test-consumer')
		await mkdir(consumer, { recursive: true })
		await symlink(producer, resolve(directory, 'node_modules/control-test-producer'), 'dir')
		await writeFile(
			resolve(producer, 'package.json'),
			JSON.stringify({
				name: 'control-test-producer',
				type: 'module',
				exports: { '.': './index.ts', './contracts': './contracts.ts' },
			}),
		)
		await writeFile(
			resolve(consumer, 'package.json'),
			JSON.stringify({ name: 'control-test-consumer', type: 'module', exports: './index.ts' }),
		)
		await writeFile(
			resolve(consumer, 'index.ts'),
			'export type * from "control-test-producer/contracts";\n',
		)
		await writeFile(
			resolve(producer, 'contracts.ts'),
			`export interface Row<T = string> { readonly id: T }
export class Token { private brand = 0; self(): this { return this } read() { return this.brand } }
/** @internal */ export interface InternalOnly { secret: true }
export interface Unused { readonly unused: true }
`,
		)
		await writeFile(
			resolve(producer, 'functions.ts'),
			`import type {Row} from './contracts.ts'
import {Token} from './contracts.ts'
export function row(): Row<number> { return {id: 1} }
export function token(): Token { return new Token() }
`,
		)
		const producerSource = `import {row, token} from './functions.ts'
export type * from './contracts.ts' with {"resolution-mode": "import"}
// An author identifier must never collide with an emitter-local alias.
const __pluxelControlType_0 = 1
export class Repository { row() { return row() } token() { void __pluxelControlType_0; return token() } }
`
		await writeFile(resolve(producer, 'index.ts'), producerSource)
		const counter = resolve(directory, 'counter.ts')
		await writeFile(
			counter,
			`import {BasePlugin, Plugin} from '@pluxel/core'
import {Repository} from ${JSON.stringify(relative(directory, resolve(producer, 'index.ts')).replaceAll('\\', '/'))}
import type {Row, Token} from ${JSON.stringify(relative(directory, resolve(producer, 'contracts.ts')).replaceAll('\\', '/'))}
import type {Row as ConsumerRow} from 'control-test-consumer'
const keepConsumerInProgram = (row: ConsumerRow) => row
void keepConsumerInProgram
@Plugin()
export class Counter extends BasePlugin {
 row() { return new Repository().row() }
 token() { return new Repository().token() }
 accept(row: Row<number>, token: Token): void { void [row, token] }
}
`,
		)
		const config = resolve(directory, 'tsconfig.json')
		const configured = JSON.parse(await readFile(config, 'utf8'))
		configured.compilerOptions.noUnusedLocals = true
		configured.compilerOptions.stripInternal = true
		const originalConfig = JSON.stringify(configured)
		await writeFile(config, originalConfig)
		const generation = await generatePluginControl({
			root: directory,
			definitions: [{ moduleId: counter, className: 'Counter', definition }],
		})
		const declarations = Object.values(generation.files).join('\n')
		expect(declarations).not.toContain('InternalOnly')
		expect(await readFile(resolve(producer, 'index.ts'), 'utf8')).toBe(producerSource)
		expect(await readFile(config, 'utf8')).toBe(originalConfig)
		const material = resolve(directory, 'material')
		for (const [path, code] of Object.entries(generation.files)) {
			const file = resolve(material, path)
			await mkdir(dirname(file), { recursive: true })
			await writeFile(file, code)
		}
		await rm(producer, { recursive: true })
		await rm(consumer, { recursive: true })
		await rm(counter)
		const usageFile = resolve(material, 'usage.mts')
		const materialTsconfig = resolve(material, 'tsconfig.json')
		await writeFile(
			usageFile,
			`import type {CounterInstance} from './index.mjs'
declare const counter: CounterInstance
const id: number = counter.row().id
const token = counter.token()
const self: typeof token = token.self()
counter.accept(counter.row(), self)
// @ts-expect-error The producer's generic Row type remains exact.
const text: string = counter.row().id
// @ts-expect-error The producer's private Token identity cannot be forged.
const forged: typeof token = {self() { return this }, read() { return 0 }}
void [id, text, self, forged]
`,
		)
		await writeFile(
			materialTsconfig,
			JSON.stringify({
				compilerOptions: {
					target: 'ES2023',
					module: 'ESNext',
					moduleResolution: 'bundler',
					strict: true,
					noEmit: true,
					skipLibCheck: true,
					types: [],
					allowImportingTsExtensions: true,
				},
				files: ['usage.mts'],
			}),
		)
		checkTypeScriptProject(material, materialTsconfig, usageFile)
	}, 30_000)

	it('keeps native ambiguity errors for conflicting type-star exports', async () => {
		const directory = await minimalFixture()
		await writeFile(resolve(directory, 'left.ts'), 'export interface Ambiguous { left: true }\n')
		await writeFile(resolve(directory, 'right.ts'), 'export interface Ambiguous { right: true }\n')
		const counter = resolve(directory, 'counter.ts')
		await writeFile(
			counter,
			(await readFile(counter, 'utf8')) +
				"\nexport type * from './left.ts'\nexport type * from './right.ts'\n",
		)
		await expect(
			generatePluginControl({
				root: directory,
				definitions: [{ moduleId: counter, className: 'Counter', definition }],
			}),
		).rejects.toThrow(/TS2308/)
	}, 30_000)

	it('preserves author value import attributes without using them on type imports', async () => {
		const directory = await minimalFixture()
		await writeFile(
			resolve(directory, 'attributes.ts'),
			'export class AttributeValue { readonly value = 1 }\n',
		)
		const counter = resolve(directory, 'counter.ts')
		const source = `import {BasePlugin, Plugin} from '@pluxel/core'
import {AttributeValue} from './attributes.ts' with {flavor: 'custom'}
@Plugin()
export class Counter extends BasePlugin { attribute(): AttributeValue { return new AttributeValue() } }
`
		await writeFile(counter, source)
		const generation = await generatePluginControl({
			root: directory,
			definitions: [{ moduleId: counter, className: 'Counter', definition }],
		})
		expect(await readFile(counter, 'utf8')).toBe(source)
		expect(Object.values(generation.files).join('\n')).toContain('attribute(): AttributeValue;')
	}, 30_000)

	it('uses the build root compiler environment independently of sorted source ownership', async () => {
		const directory = await minimalFixture()
		await writeFile(
			resolve(directory, 'root.d.ts'),
			'declare global { interface BuildRootAmbient { root: true } } export {}',
		)
		const foreign = resolve(directory, '000-foreign')
		await mkdir(foreign)
		await writeFile(
			resolve(foreign, 'tsconfig.json'),
			JSON.stringify({ compilerOptions: { types: ['missing-foreign-environment'] } }),
		)
		await writeFile(
			resolve(foreign, 'foreign.ts'),
			`import {BasePlugin, Plugin} from '@pluxel/core'
@Plugin()
export class Foreign extends BasePlugin { value(input:BuildRootAmbient):BuildRootAmbient{return input} }`,
		)
		const generation = await generatePluginControl({
			root: directory,
			definitions: [
				{ moduleId: resolve(directory, 'counter.ts'), className: 'Counter', definition },
				{
					moduleId: resolve(foreign, 'foreign.ts'),
					className: 'Foreign',
					definition: {
						entry: { kind: 'source-entry', sourceSpace: 'app', path: '000-foreign/foreign.ts' },
						exportName: 'Foreign',
					},
				},
			],
		})
		expect(generation.manifest.definitions).toHaveLength(2)
		expect(Object.keys(generation.inputs)).toContain(resolve(directory, 'tsconfig.json'))
		expect(Object.keys(generation.inputs)).not.toContain(resolve(foreign, 'tsconfig.json'))
	}, 30_000)

	it('follows actual tsdown custom-project and no-project selections', async () => {
		const directory = await minimalFixture()
		const envTypes = resolve(directory, 'node_modules/@types/fixture-env')
		await mkdir(envTypes, { recursive: true })
		await writeFile(
			resolve(envTypes, 'package.json'),
			JSON.stringify({ name: '@types/fixture-env', types: 'index.d.ts' }),
		)
		await writeFile(
			resolve(envTypes, 'index.d.ts'),
			'declare global { interface FixtureEnv { ok: true } } export {}\n',
		)
		const entry = resolve(directory, 'plain.ts')
		await writeFile(
			entry,
			`import {BasePlugin, Plugin} from '@pluxel/core'
@Plugin()
export class Plain extends BasePlugin { readonly value = 1n }`,
		)
		const configured = JSON.parse(await readFile(resolve(directory, 'tsconfig.json'), 'utf8'))
		await writeFile(
			resolve(directory, 'control.build.json'),
			JSON.stringify({
				...configured,
				compilerOptions: { ...configured.compilerOptions, types: ['fixture-env'] },
			}),
		)
		configured.compilerOptions.types = ['missing-root-environment']
		await writeFile(resolve(directory, 'tsconfig.json'), JSON.stringify(configured))
		for (const tsconfig of ['control.build.json', false] as const) {
			const semantics = createSemanticsPlugin({ root: directory })
			const semanticPlugin = semantics.plugin as TsdownPlugin
			let inputs: readonly string[] = []
			const { bundles } = await pack({
				config: false,
				cwd: directory,
				entry,
				tsconfig,
				outDir: tsconfig === false ? 'without-project' : 'custom-project',
				dts: false,
				report: false,
				logLevel: 'silent',
				external: ['@pluxel/core'],
				plugins: [
					semanticPlugin,
					controlPlugin({
						root: directory,
						semantics,
						onGenerated: (generation) => {
							inputs = Object.keys(generation.inputs)
						},
					}),
				],
			})
			await Promise.all(bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
			expect(inputs).not.toContain(resolve(directory, 'tsconfig.json'))
			expect(inputs.includes(resolve(directory, 'control.build.json'))).toBe(tsconfig !== false)
			const manifest = JSON.parse(
				await readFile(
					resolve(
						directory,
						tsconfig === false ? 'without-project' : 'custom-project',
						'control/manifest.json',
					),
					'utf8',
				),
			)
			expect(manifest.definitions).toHaveLength(1)
		}
	}, 30_000)

	it('preserves the author Node-only libraries and target constraints', async () => {
		const directory = await minimalFixture({
			deps: ['@types/node'],
			types: ['node'],
		})
		const config = resolve(directory, 'tsconfig.json')
		const configured = JSON.parse(await readFile(config, 'utf8'))
		configured.compilerOptions.lib = ['ES2024']
		configured.compilerOptions.target = 'ES2024'
		configured.compilerOptions.customConditions = ['@pluxel/hmr']
		const original = JSON.stringify(configured)
		await writeFile(config, original)
		const counter = resolve(directory, 'counter.ts')
		const counterSource = await readFile(counter, 'utf8')
		const source =
			"import {Readable} from 'node:stream'\n" +
			counterSource.replace(
				'self(): this',
				'stream(value:Readable):ReadableStream<Uint8Array>{return Readable.toWeb(value) as ReadableStream<Uint8Array>}\n self(): this',
			)
		await writeFile(counter, source)
		const generate = () =>
			generatePluginControl({
				root: directory,
				definitions: [{ moduleId: counter, className: 'Counter', definition }],
			})
		const generation = await generate()
		expect(
			Object.keys(generation.inputs).some((path) => /\/lib\.dom(?:\.iterable)?\.d\.ts$/.test(path)),
		).toBe(false)
		expect(await readFile(config, 'utf8')).toBe(original)
		configured.compilerOptions.target = 'ES2017'
		const limited = JSON.stringify(configured)
		await writeFile(config, limited)
		await writeFile(
			counter,
			source.replace('self(): this', 'named():RegExp{return /(?<name>x)/}\n self(): this'),
		)
		await expect(generate()).rejects.toThrow(
			/Named capturing groups are only available when targeting 'ES2018' or later/,
		)
		expect(await readFile(config, 'utf8')).toBe(limited)
	}, 30_000)

	it('retains upstream suppressed optional external types and hashes their actual resolution', async () => {
		const { directory, declaration, generate } = await externalTypesFixture()
		const body =
			"type OptionalElectron = typeof import('control-test-electron');\nexport interface OptionalSdk { readonly electron:OptionalElectron }\n"
		const ignored = '// @ts-ignore this is any when the optional SDK is absent\n' + body
		await writeFile(declaration, ignored)
		const absent = await generate()
		expect(await readFile(declaration, 'utf8')).toBe(ignored)
		expect(absent.definitionInputs[pluginDefinitionIndexKey(definition)]).toContain(declaration)
		expect(
			Object.keys(absent.inputs).some((path) => path.includes('/control-test-electron/')),
		).toBe(false)
		const optionalUsage = resolve(directory, 'optional-usage.ts')
		const optionalTsconfig = resolve(directory, 'optional-tsconfig.json')
		await writeFile(
			optionalUsage,
			"import type {OptionalSdk} from 'control-test-sdk'; declare const sdk:OptionalSdk; const value:string=sdk.electron.originalAnyContract; void value\n",
		)
		await writeFile(
			optionalTsconfig,
			JSON.stringify({
				compilerOptions: {
					target: 'ES2023',
					module: 'ESNext',
					moduleResolution: 'bundler',
					strict: true,
					strictNullChecks: true,
					skipLibCheck: false,
					noEmit: true,
					types: [],
				},
				files: ['optional-usage.ts'],
				include: [],
			}),
		)
		checkTypeScriptProject(directory, optionalTsconfig, optionalUsage)
		await writeFile(
			declaration,
			'// @ts-expect-error optional dependency\n\n// retained comment\n' + body,
		)
		await expect(generate()).resolves.toHaveProperty('format', 5)
		await writeFile(declaration, ignored)
		const installed = resolve(directory, 'node_modules/control-test-electron')
		await mkdir(installed)
		await writeFile(
			resolve(installed, 'package.json'),
			JSON.stringify({ name: 'control-test-electron', types: 'index.d.ts' }),
		)
		const installedTypes = resolve(installed, 'index.d.ts')
		await writeFile(installedTypes, 'export declare function launch():Promise<void>\n')
		const present = await generate()
		expect(present.definitionInputs[pluginDefinitionIndexKey(definition)]).toContain(installedTypes)
		expect(present.manifest.definitions[0]!.contracts.instance).not.toBe(
			absent.manifest.definitions[0]!.contracts.instance,
		)
		expect(present.manifest.definitions[0]!.contracts.config).toBe(
			absent.manifest.definitions[0]!.contracts.config,
		)
	}, 30_000)

	it('accepts native ambient module declarations and rejects the same bare import without its provider', async () => {
		const { directory, declaration, generate } = await externalTypesFixture()
		const provider = resolve(directory, 'native-module.d.ts')
		await writeFile(
			provider,
			'declare module "control-test-native-module" { export interface NativeHandle { readonly id: string } }',
		)
		await writeFile(
			declaration,
			'import type {NativeHandle} from "control-test-native-module"; export interface OptionalSdk { readonly handle: NativeHandle }',
		)
		const generation = await generate()
		expect(Object.keys(generation.inputs)).toContain(provider)
		expect(generation.manifest.definitions).toHaveLength(1)
		await rm(provider)
		await expect(generate()).rejects.toThrow(
			/Cannot resolve emitted declaration import "control-test-native-module"/,
		)
	}, 30_000)

	it('rejects missing external types when a string literal mimics a directive', async () => {
		const { declaration, generate } = await externalTypesFixture()
		const body =
			"type OptionalElectron = typeof import('control-test-electron');\nexport interface OptionalSdk { readonly electron:OptionalElectron }\n"
		await writeFile(declaration, 'export type Example = "// @ts-ignore";\n' + body)
		await expect(generate()).rejects.toThrow(
			/Cannot resolve emitted declaration import.*control-test-electron/,
		)
	}, 30_000)

	it('resolves author type directives from the project and reports missing inputs without rewriting them', async () => {
		const directory = await minimalFixture()
		const ambientTypes = resolve(directory, 'node_modules/@types/fixture-ambient')
		await mkdir(ambientTypes, { recursive: true })
		await writeFile(
			resolve(ambientTypes, 'package.json'),
			JSON.stringify({ name: '@types/fixture-ambient', types: 'index.d.ts' }),
		)
		await writeFile(
			resolve(ambientTypes, 'index.d.ts'),
			'declare global { interface FixtureAmbientEnv { ok: true } } export {}\n',
		)
		const config = resolve(directory, 'tsconfig.json')
		const configured = JSON.parse(await readFile(config, 'utf8'))
		const environment = resolve(directory, 'node_modules/control-test-environment')
		const environmentTypes = resolve(environment, 'types/client.d.ts')
		await mkdir(dirname(environmentTypes), { recursive: true })
		await writeFile(
			resolve(environment, 'package.json'),
			JSON.stringify({
				name: 'control-test-environment',
				exports: { './client': { types: './types/client.d.ts' } },
			}),
		)
		await writeFile(
			environmentTypes,
			'declare global { interface ControlConfiguredEnvironment { label:string } } export {}\n',
		)
		const nodeProvider = resolve(directory, 'node-environment.ts')
		await writeFile(
			nodeProvider,
			'/// <reference types="fixture-ambient" preserve="true" />\nexport function observe(value:object):void{void value}\n',
		)
		configured.compilerOptions.types = ['control-test-environment/client']
		const original = JSON.stringify(configured)
		await writeFile(config, original)
		const counter = resolve(directory, 'counter.ts')
		const source = await readFile(counter, 'utf8')
		await writeFile(
			counter,
			"import {observe} from './node-environment.ts'\n" +
				source
					.replace('this.brand++; return this', 'observe(this); this.brand++; return this')
					.replace(
						'self(): this',
						'environment(value:ControlConfiguredEnvironment):ControlConfiguredEnvironment{return value}\n self(): this',
					),
		)
		const generate = () =>
			generatePluginControl({
				root: directory,
				definitions: [{ moduleId: counter, className: 'Counter', definition }],
			})
		const generation = await generate()
		expect(Object.keys(generation.inputs)).toContain(environmentTypes)
		expect(Object.keys(generation.inputs)).toContain(nodeProvider)
		expect(await readFile(config, 'utf8')).toBe(original)
		configured.compilerOptions.types = ['control-test-missing-types']
		const missing = JSON.stringify(configured)
		await writeFile(config, missing)
		await expect(generate()).rejects.toThrow(
			"Cannot find type definition file for 'control-test-missing-types'",
		)
		expect(await readFile(config, 'utf8')).toBe(missing)
	}, 30_000)

	it('retains ambient types admitted through an implementation-only import after native declaration emit', async () => {
		const directory = await minimalFixture()
		const ambientTypes = resolve(directory, 'node_modules/@types/fixture-ambient')
		await mkdir(ambientTypes, { recursive: true })
		await writeFile(
			resolve(ambientTypes, 'package.json'),
			JSON.stringify({ name: '@types/fixture-ambient', types: 'index.d.ts' }),
		)
		await writeFile(
			resolve(ambientTypes, 'index.d.ts'),
			'declare global { interface FixtureAmbientToken { ok: true } } export {}\n',
		)
		const config = resolve(directory, 'tsconfig.json')
		const original = await readFile(config, 'utf8')
		const loader = resolve(directory, 'node_modules/control-test-ambient-loader')
		await mkdir(loader, { recursive: true })
		await writeFile(
			resolve(loader, 'package.json'),
			JSON.stringify({ name: 'control-test-ambient-loader', types: 'index.d.ts' }),
		)
		await writeFile(
			resolve(loader, 'index.d.ts'),
			'/// <reference types="fixture-ambient" />\nexport declare function observe(value:object):void\n',
		)
		const counter = resolve(directory, 'counter.ts')
		const source = await readFile(counter, 'utf8')
		await writeFile(
			counter,
			"import {observe} from 'control-test-ambient-loader'\n" +
				source.replace('this.brand++; return this', 'observe(this); this.brand++; return this'),
		)
		const generation = await generatePluginControl({
			root: directory,
			definitions: [{ moduleId: counter, className: 'Counter', definition }],
		})
		expect(generation.manifest.definitions[0]!.contracts.instance).toMatch(/^sha256:/)
		expect(generation.definitionInputs[pluginDefinitionIndexKey(definition)]).toContain(
			resolve(loader, 'index.d.ts'),
		)
		expect(
			Object.keys(generation.inputs).some((path) =>
				path.includes('/@types/fixture-ambient/index.d.ts'),
			),
		).toBe(true)
		expect(generation.files['index.d.mts']).not.toContain('observe')
		expect(await readFile(config, 'utf8')).toBe(original)
	}, 30_000)

	it('keeps implementation JSON out of ambient contracts and freezes public JSON dependencies', async () => {
		const directory = await minimalFixture()
		const counter = resolve(directory, 'counter.ts')
		const internal = resolve(directory, 'internal.json')
		const publicData = resolve(directory, 'public.json')
		await writeFile(internal, '{"version":"internal"}\n')
		const publicSource = '{"enabled":true,"nested":{"count":1},"list":["one"]}\n'
		await writeFile(publicData, publicSource)
		const source = await readFile(counter, 'utf8')
		await writeFile(
			counter,
			"import internal from './internal.json'\nimport publicData from './public.json'\n" +
				source.replace(
					'self(): this',
					'version():string{return internal.version}\n jsonContract(value:typeof publicData):typeof publicData{return value}\n self(): this',
				),
		)
		const generate = () =>
			generatePluginControl({
				root: directory,
				definitions: [{ moduleId: counter, className: 'Counter', definition }],
			})
		const generation = await generate()
		expect(Object.keys(generation.inputs)).toEqual(expect.arrayContaining([internal, publicData]))
		const dependencies = generation.definitionInputs[pluginDefinitionIndexKey(definition)]!
		expect(dependencies).toContain(publicData)
		expect(dependencies).not.toContain(internal)
		expect(Object.keys(generation.files).some((path) => path.endsWith('/internal.json'))).toBe(
			false,
		)
		expect(
			Object.entries(generation.files).find(([path]) => path.endsWith('/public.json'))?.[1],
		).toBe(publicSource)
		await writeFile(internal, '{"version":"changed implementation"}\n')
		const changed = await generate()
		expect(changed.manifest.definitions[0]!.contracts).toEqual(
			generation.manifest.definitions[0]!.contracts,
		)
		const consumer = resolve(directory, 'consumer')
		await mkdir(consumer)
		for (const [path, text] of Object.entries(generation.files)) {
			const file = resolve(consumer, path)
			await mkdir(dirname(file), { recursive: true })
			await writeFile(file, text)
		}
		await Promise.all([rm(internal), rm(publicData)])
		const usageFile = resolve(consumer, 'usage.mts')
		const consumerTsconfig = resolve(consumer, 'tsconfig.json')
		await writeFile(
			usageFile,
			`import type {CounterInstance} from './index.mjs'
declare const counter:CounterInstance
const enabled:boolean=counter.jsonContract({enabled:false,nested:{count:2},list:['two']}).enabled
// @ts-expect-error JSON declaration references preserve their original member types.
counter.jsonContract({enabled:true,nested:{count:'invalid'},list:[]})
void enabled
`,
		)
		await writeFile(
			consumerTsconfig,
			JSON.stringify({
				compilerOptions: {
					target: 'ES2023',
					module: 'ESNext',
					moduleResolution: 'bundler',
					strict: true,
					strictNullChecks: true,
					skipLibCheck: true,
					resolveJsonModule: true,
					noEmit: true,
					types: [],
				},
				files: ['usage.mts'],
				include: [],
			}),
		)
		checkTypeScriptProject(consumer, consumerTsconfig, usageFile)
	}, 30_000)

	it('describes imported JSON configuration defaults and changes their configuration contract', async () => {
		const directory = await minimalFixture({ deps: ['valibot'] })
		const counter = resolve(directory, 'counter.ts')
		const defaults = resolve(directory, 'defaults.json')
		await writeFile(defaults, '{"count":2}\n')
		await writeFile(
			counter,
			`import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
import * as v from 'valibot'
import defaults from './defaults.json'
const DEFAULT_COUNT = defaults.count
const CounterConfig = v.object({ count: v.optional(v.pipe(v.number(), v.minValue(0)), DEFAULT_COUNT) })
@Plugin()
export class Counter extends BasePlugin {
 static readonly [PLUXEL_SPEC] = { config: CounterConfig }
 private readonly config = this.$use.config(CounterConfig)
}
`,
		)
		const generate = () =>
			generatePluginControl({
				root: directory,
				definitions: [{ moduleId: counter, className: 'Counter', definition }],
			})
		const before = await generate()
		expect(before.files['config.d.mts']).toContain('defaults.count')
		expect(before.files['config.d.mts']).toContain('{"count":2}')
		expect(before.definitionInputs[pluginDefinitionIndexKey(definition)]).toContain(defaults)
		await writeFile(defaults, '{"count":5}\n')
		const after = await generate()
		expect(after.files['config.d.mts']).toContain('{"count":5}')
		expect(after.manifest.definitions[0]!.contracts.config).not.toBe(
			before.manifest.definitions[0]!.contracts.config,
		)
	}, 30_000)

	it('isolates independent definitions and propagates public declaration dependencies', async () => {
		const directory = await minimalFixture()
		const counter = resolve(directory, 'counter.ts'),
			sibling = resolve(directory, 'sibling.ts'),
			payload = resolve(directory, 'payload.ts')
		await writeFile(payload, 'export interface Payload { readonly id: string }\n')
		await writeFile(
			resolve(directory, 'metrics.ts'),
			"import type {Counter} from './counter.ts'; export const instances:Counter[]=[]; export function record(_value:object):void{}\n",
		)
		await writeFile(
			counter,
			`import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
import { record } from './metrics.ts'
import type { Payload } from './payload.ts'
${STANDARD_SCHEMA_HELPER}
const CounterConfig = schema<{ count?: number }, { count: number }>()
@Plugin()
export class Counter extends BasePlugin {
 static readonly [PLUXEL_SPEC] = { config: CounterConfig }
 private brand = 0
 private readonly config = this.$use.config(CounterConfig)
 same(other: Counter): Counter { record(this); this.brand++; return other }
 payload(value: Payload): Payload { return value }
}
`,
		)
		const independent = `import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
import { record } from './metrics.ts'
${STANDARD_SCHEMA_HELPER}
const SiblingConfig = schema<{ enabled?: boolean }, { enabled: boolean }>()
@Plugin()
export class Sibling extends BasePlugin {
 static readonly [PLUXEL_SPEC] = { config: SiblingConfig }
 private readonly config = this.$use.config(SiblingConfig)
 touch(): void { record(this) }
}
`
		await writeFile(sibling, independent)
		const siblingDefinition = {
			...definition,
			entry: { ...definition.entry, path: 'sibling.ts' },
			exportName: 'Sibling',
		}
		const definitions = [
			{ moduleId: counter, className: 'Counter', definition },
			{ moduleId: sibling, className: 'Sibling', definition: siblingDefinition },
		]
		const generate = () => generatePluginControl({ root: directory, definitions })
		const contracts = (generation: Awaited<ReturnType<typeof generate>>, name: string) =>
			generation.manifest.definitions.find((entry) => entry.exportName === name)!.contracts
		const before = await generate()
		expect(before.definitionInputs[pluginDefinitionIndexKey(definition)]).toContain(payload)
		expect(before.definitionInputs[pluginDefinitionIndexKey(siblingDefinition)]).not.toContain(
			payload,
		)
		expect(before.definitionInputs[pluginDefinitionIndexKey(siblingDefinition)]).not.toContain(
			counter,
		)
		await writeFile(payload, 'export interface Payload { readonly id: number }\n')
		const changed = await generate()
		expect(contracts(changed, 'Counter').instance).not.toBe(contracts(before, 'Counter').instance)
		expect(contracts(changed, 'Counter').config).toBe(contracts(before, 'Counter').config)
		expect(contracts(changed, 'Sibling')).toEqual(contracts(before, 'Sibling'))
		await writeFile(
			sibling,
			"import type {Counter} from './counter.ts'\n" +
				independent.replace(
					'touch(): void',
					'peer(value:Counter):Counter{return value}\n touch(): void',
				),
		)
		const related = await generate()
		expect(related.definitionInputs[pluginDefinitionIndexKey(siblingDefinition)]).toContain(payload)
		await writeFile(payload, 'export interface Payload { readonly id: boolean }\n')
		const relatedChanged = await generate()
		expect(contracts(relatedChanged, 'Sibling').instance).not.toBe(
			contracts(related, 'Sibling').instance,
		)
		expect(contracts(relatedChanged, 'Sibling').config).toBe(contracts(related, 'Sibling').config)
	}, 45_000)

	it('emits complete native class declarations, readable config witnesses, and author JSDoc without evaluating source', async () => {
		const directory = await valibotFixture()
		const config = resolve(directory, 'tsconfig.json')
		const configured = JSON.parse(await readFile(config, 'utf8'))
		configured.compilerOptions.removeComments = true
		configured.compilerOptions.stripInternal = true
		const originalConfig = JSON.stringify(configured)
		await writeFile(config, originalConfig)
		const file = resolve(directory, 'counter.ts')
		const classDocumentation = `/** Counter author entry.
 * @example const current = counter.self()
 * @deprecated Author migration guidance.
 */`
		const methodDocumentation = `/** Author method contract.
 * @param other Another original Counter instance.
 * @returns The original supplied instance.
 * @example counter.same(counter)
 */`
		const original = await readFile(file, 'utf8')
		const documented = original
			.replace(
				'const CounterConfig =',
				'/** Author Schema definition and defaults. */\nconst CounterConfig =',
			)
			.replace(
				'export abstract class BusinessBase extends BasePlugin { inherited',
				'/** Author business base contract. */\nexport abstract class BusinessBase extends BasePlugin {\n /** Author inherited generic method. */\n inherited',
			)
			.replace(
				'export class NativeHandle',
				'/** Author nominal handle contract. */\nexport class NativeHandle',
			)
			.replace(
				'@Plugin({ provides: BusinessBase })',
				`const EXAMPLE_DOCUMENTATION = '/** Not attached author documentation. */'\n${classDocumentation}\n@Plugin({ provides: BusinessBase })`,
			)
			.replace(
				'private brand = 0',
				'/** @internal Author internal member. */\n internalOnly():void {}\n protected hiddenFromScripts():void {}\n private brand = 0',
			)
			.replace(
				'private readonly config =',
				'/** Author managed configuration source. */\n private readonly config =',
			)
			.replace(
				'readonly part =',
				'/** Author Part property.\n  * @deprecated Author Part migration guidance.\n  */\n readonly part =',
			)
			.replace('same(other:Counter)', `${methodDocumentation}\n same(other:Counter)`)
		await writeFile(file, documented)
		const payload = resolve(directory, 'payload.ts')
		const payloadDocumentation =
			'/** Author associated Payload contract. */\nexport interface Payload {\n /** Author Payload identity. */\n readonly id: string\n}\n'
		await writeFile(payload, payloadDocumentation)
		const generate = () =>
			generatePluginControl({
				root: directory,
				definitions: [{ moduleId: file, className: 'Counter', definition }],
			})
		const before = await generate()
		await expect(verifyPluginControlMaterial(before.manifest, before.files)).resolves.toEqual(
			before.manifest,
		)
		const index = before.files['index.d.mts']!
		const [catalogEntry] = parseControlCatalog(before.files['catalog.json']!, before.manifest)
		expect(catalogEntry).toMatchObject({
			kind: 'plugin',
			reference: 'source:app/counter.ts::Counter',
			exportName: 'Counter',
			hasConfig: true,
			documentation: 'Counter author entry.',
		})
		expect([...catalogEntry!.members!].sort()).toEqual(
			[
				'part',
				'same',
				'handle',
				'self',
				'payload',
				'ambient',
				'overload',
				'generic',
				'inherited',
			].sort(),
		)
		expect(before.files['index.mjs']).not.toMatch(/CounterPart|throw new/)
		expect(index).toContain(`${classDocumentation}\nexport type CounterInstance`)
		expect(index).toMatch(/export type CounterInstance = import\("[^"]+"\)\.Counter\b/)
		expect(index).toContain(`${classDocumentation}\nexport declare const Counter`)
		expect(index).not.toContain('Not attached author documentation')
		expect(index).toContain('Schema input before validation, defaults and transforms')
		expect(index).toContain('Validated Schema output after defaults and transforms')
		expect(index).toContain('{@link CounterConfigDeclaration}')
		expect(index).toContain('Author managed configuration source')
		expect(index).toContain('export type { CounterConfigDeclaration } from "./config.mjs"')
		expect(index).not.toContain('DEFAULT_COUNT = 2')
		expect(before.files['config.d.mts']).toContain('Author Schema definition and defaults')
		expect(before.files['config.d.mts']).toContain('DEFAULT_COUNT = 2')
		expect(before.files['config.d.mts']).toContain('v.minValue(0)')
		expect(before.files['config.d.mts']).toContain('"path": readonly ["part"]')
		const declarations = Object.entries(before.files)
			.filter(([path]) => path.startsWith('types/') && /\.d\.[cm]?ts$/.test(path))
			.map(([, code]) => code)
			.join('\n')
		expect(declarations).not.toContain('__pluxelControlInstance_Counter')
		for (const marker of [
			'Counter author entry.',
			'Author method contract.',
			'@param other Another original Counter instance.',
			'@returns The original supplied instance.',
			'@example counter.same(counter)',
			'@deprecated Author Part migration guidance.',
			'Author business base contract.',
			'Author inherited generic method.',
			'Author nominal handle contract.',
			'Author associated Payload contract.',
			'Author Payload identity.',
		])
			expect(declarations).toContain(marker)
		expect(declarations).not.toContain('internalOnly')
		expect(declarations).not.toContain('this.brand++')
		expect(declarations).not.toContain('control generation must never evaluate implementation')

		// Revising comments must update emitted JSDoc and snapshot without changing local contracts.
		await writeFile(
			file,
			documented
				.replaceAll('Author', 'Revised author')
				.replace('Counter author entry.', 'Revised Counter author entry.'),
		)
		await writeFile(payload, payloadDocumentation.replaceAll('Author', 'Revised author'))
		const revised = await generate()
		expect(revised.files['index.d.mts']).toContain('Revised Counter author entry.')
		expect(revised.snapshot).not.toBe(before.snapshot)
		expect(revised.manifest.definitions[0]!.contracts).toEqual(
			before.manifest.definitions[0]!.contracts,
		)
		expect(await readFile(config, 'utf8')).toBe(originalConfig)

		// Verify closed control material via openControl and a real tsc CLI consumer after deleting sources.
		const consumer = resolve(directory, 'consumer')
		await mkdir(consumer)
		for (const [path, text] of Object.entries(before.files)) {
			const target = resolve(consumer, path)
			await mkdir(dirname(target), { recursive: true })
			await writeFile(target, text)
		}
		await Promise.all(
			['counter.ts', 'part.ts', 'payload.ts', 'ambient.d.ts', 'detail.d.ts'].map((path) =>
				rm(resolve(directory, path)),
			),
		)
		using catalog = await openControl(consumer)
		const usage = await catalog.inspectPlugin(definition, { member: 'payload' })
		expect(usage.members[0]?.signatures).toEqual(['payload(value: Payload): Payload;'])
		expect(usage.types.map((type) => type.name)).toContain('Payload')
		const configInspection = await catalog.inspectConfig(definition)
		expect(configInspection?.input).toMatch(/count\?:\s*number/)
		expect(configInspection?.output).toMatch(/count:\s*number/)
		expect(configInspection?.sources.map((source) => source.path)).toContainEqual(['part'])
		expect(configInspection?.dependencies.map((item) => item.declaration).join('\n')).toContain(
			'DEFAULT_COUNT',
		)
		await writeFile(
			resolve(consumer, 'usage.mts'),
			`import {Counter} from './index.mjs'
import type {CounterInstance,CounterConfigInput,CounterConfigOutput} from './index.mjs'
import type { ScriptSdk } from '@pluxel/agent-sdk/host'
declare const sdk:ScriptSdk
const {instance:counter}=await sdk.plugin(Counter).instance()
const same:CounterInstance=counter.same(counter)
const self:CounterInstance=counter.self()
counter.part.owner().same(counter)
const inherited:{id:string}=counter.inherited({id:'yes'})
const exact:'value'=counter.generic({id:'value' as const}).id
const text:string=counter.overload('a')
const number:number=counter.overload(1)
const input:CounterConfigInput={}
const output:CounterConfigOutput={count:2,note:'',part:{enabled:true}}
counter.ambient({rank:1,label:'kept'})
// @ts-expect-error Explicit ambient declaration roots remain part of the closed material.
counter.ambient({label:'missing rank'})
// @ts-expect-error Invalid original Payload member.
counter.payload({id:1})
// @ts-expect-error Private nominal state cannot be forged structurally.
const forged:CounterInstance={same:counter.same,self:counter.self}
// @ts-expect-error Output includes defaults and required Part output.
const missing:CounterConfigOutput={}
void [same,self,inherited,exact,text,number,input,output,forged,missing]
`,
		)
		await writeFile(
			resolve(consumer, 'tsconfig.json'),
			JSON.stringify({
				compilerOptions: {
					target: 'ES2023',
					module: 'ESNext',
					moduleResolution: 'bundler',
					lib: ['ES2024', 'DOM', 'DOM.Iterable', 'ESNext.Disposable'],
					types: ['node'],
					strict: true,
					skipLibCheck: true,
					noEmit: true,
					allowImportingTsExtensions: true,
				},
				files: ['usage.mts'],
			}),
		)
		await run(
			process.execPath,
			[
				resolve(dirname(require.resolve('typescript/package.json')), 'bin/tsc'),
				'--project',
				resolve(consumer, 'tsconfig.json'),
				'--pretty',
				'false',
			],
			{ maxBuffer: 1024 * 1024 },
		)
	}, 45_000)

	it('rejects a scalar configuration output before publishing an invalid descriptor declaration', async () => {
		const directory = await minimalFixture()
		const file = resolve(directory, 'counter.ts')
		await writeFile(
			file,
			`import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
${STANDARD_SCHEMA_HELPER}
const CounterConfig = schema<Record<string, never>, string>()
@Plugin()
export class Counter extends BasePlugin {
 static readonly [PLUXEL_SPEC] = { config: CounterConfig }
 private readonly config = this.$use.config(CounterConfig)
}
`,
		)
		await expect(
			generatePluginControl({
				root: directory,
				definitions: [{ moduleId: file, className: 'Counter', definition }],
			}),
		).rejects.toThrow(/Type 'string' does not satisfy the constraint 'object'/)
	}, 30_000)

	it('preserves ordinary export names and aliases strict bindings or declaration helper collisions', async () => {
		const directory = await minimalFixture()
		const generation = await generatePluginControl({
			root: directory,
			definitions: [
				'Object',
				'eval',
				'arguments',
				'__pluxel_control_reference',
				'__pluxel_control_reference$',
				'PluginDescriptor',
				'__ControlInput',
				'Counter',
				'CounterConfigInput',
			].map((exportName) => ({
				moduleId: resolve(directory, 'counter.ts'),
				className: 'Counter',
				definition: { ...definition, exportName },
			})),
		})
		const names = generation.manifest.definitions.map((entry) => entry.exportName)
		expect(names).toContain('Object')
		expect(names).toContain('__pluxel_control_reference')
		expect(names).toContain('__pluxel_control_reference$')
		expect(names).not.toContain('eval')
		expect(names).not.toContain('arguments')
		expect(names).not.toContain('PluginDescriptor')
		expect(names).not.toContain('__ControlInput')
		expect(names).not.toContain('CounterConfigInput')
		const generatedModule = resolve(directory, 'control-descriptors.mjs')
		await writeFile(generatedModule, generation.files['index.mjs']!)
		const namespace = await import(pathToFileURL(generatedModule).href)
		expect(Object.keys(namespace).sort()).toEqual(names.toSorted())
	}, 30_000)

	it('routes control generation through Rolldown and records package-root re-exports, subpath plugins, and frozen descriptors', async () => {
		const directory = await minimalFixture()
		const packageName = '@fixture/orders'
		const packageJsonPath = resolve(directory, 'package.json')
		await writeFile(
			packageJsonPath,
			JSON.stringify({
				name: packageName,
				type: 'module',
				exports: { '.': './root.ts', './tools': './tools.ts' },
			}),
		)
		await writeFile(
			resolve(directory, 'root.ts'),
			"export * from './orders.ts'\nexport { Tracking as Shipment } from './tracking.ts'\n",
		)
		for (const [file, name] of [
			['tracking', 'Tracking'],
			['tools', 'Tools'],
		]) {
			await writeFile(
				resolve(directory, file + '.ts'),
				`import { BasePlugin, Plugin } from '@pluxel/core'
@Plugin() export class ${name} extends BasePlugin {}`,
			)
		}
		await writeFile(
			resolve(directory, 'parts.ts'),
			`
			import { PluginPart, definePluginRef, type PluginInitContext } from '@pluxel/core'
			import { Tools } from './tools.ts'
			import type { Tracking } from './tracking.ts'
			const OptionalTracking = definePluginRef<Tracking>()
			class Nested extends PluginPart<Part> {
				constructor(readonly tools: Tools) { super() }
				override init(init: PluginInitContext) {
					init.optional(OptionalTracking)
					init.attachTo(OptionalTracking, () => {})
				}
			}
			export class Part extends PluginPart { readonly child = this.$use.part(Nested) }
		`,
		)
		await writeFile(
			resolve(directory, 'orders.ts'),
			`
			import { BasePlugin, PLUXEL_SPEC, Plugin, definePluginRef, type PluginInitContext } from '@pluxel/core'
			import { Part } from './parts.ts'
			import type { Tools } from './tools.ts'
			const OptionalTools = definePluginRef<Tools>()
			export abstract class OrdersBackend extends BasePlugin {}
			@Plugin({ provides: OrdersBackend }) export class Orders extends OrdersBackend {
				static readonly [PLUXEL_SPEC] = { forkable: true } as const
				readonly first = this.$use.part(Part)
				readonly second = this.$use.part(Part)
				override init(init: PluginInitContext) { init.optional(OptionalTools) }
			}
		`,
		)
		const semantics = createSemanticsPlugin({ root: directory, packageJsonPath })
		const { bundles } = await pack({
			config: false,
			cwd: directory,
			entry: ['root.ts', 'tools.ts'],
			report: false,
			logLevel: 'silent',
			dts: false,
			external: [/^@pluxel\//],
			plugins: [
				semantics.plugin as TsdownPlugin,
				configSchemaPlugin() as TsdownPlugin,
				controlPlugin({ root: directory, semantics }),
			],
		})
		await Promise.all(bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
		const manifest = parsePluginControlManifest(
			JSON.parse(await readFile(resolve(directory, 'dist/control/manifest.json'), 'utf8')),
		)
		expect(manifest.format).toBe(5)
		expect(manifest.definitions.map((item) => item.forkable)).toEqual([true, false, false])
		const rootEntry = { kind: 'package-root', packageName }
		expect(manifest.definitions.map((item) => item.definition)).toEqual([
			{ entry: rootEntry, exportName: 'Orders' },
			{ entry: rootEntry, exportName: 'Shipment' },
			{ entry: { kind: 'package-subpath', packageName, subpath: './tools' }, exportName: 'Tools' },
		])
		const [orders, tracking, tools] = manifest.definitions.map((item) => item.definition)
		const control = await import(pathToFileURL(resolve(directory, 'dist/control/index.mjs')).href)
		expect(control.Orders.definitionAddress()).toEqual(orders)
		expect(typeof control.Orders.fork).toBe('function')
		expect(control.Orders.fork('east').nodeAddress()).toEqual({
			variant: 'fork',
			definition: orders,
			forkId: 'east',
		})
		expect('fork' in control.Shipment).toBe(false)
		expect(Object.isFrozen(control.Orders.definitionAddress().entry)).toBe(true)
		const dependencies = parsePluginControlDependencies(
			await readFile(resolve(directory, 'dist/control/dependencies.json'), 'utf8'),
			manifest,
		)
		expect(dependencies.get(pluginDefinitionIndexKey(orders!))).toEqual({
			requires: [tools],
			optional: [tracking],
			attachments: [tracking],
			provides: { entry: rootEntry, exportName: 'OrdersBackend' },
			forkable: true,
		})
		expect(dependencies.get(pluginDefinitionIndexKey(tracking!))).toEqual({
			requires: [],
			optional: [],
			forkable: false,
		})
	}, 30_000)

	it('normalizes bigint class literals without losing their value in the instance contract', async () => {
		const directory = await minimalFixture()
		const file = resolve(directory, 'counter.ts')
		const original = await readFile(file, 'utf8')
		const source = original.replace(
			'private brand = 0',
			'readonly literal = 1n\n private brand = 0',
		)
		await writeFile(file, source)
		const generate = () =>
			generatePluginControl({
				root: directory,
				definitions: [{ moduleId: file, className: 'Counter', definition }],
			})
		const before = await generate()
		await writeFile(file, source.replace('readonly literal = 1n', 'readonly literal = 2n'))
		const changed = await generate()
		expect(changed.manifest.definitions[0]!.contracts.instance).not.toBe(
			before.manifest.definitions[0]!.contracts.instance,
		)
		expect(changed.manifest.definitions[0]!.contracts.config).toBe(
			before.manifest.definitions[0]!.contracts.config,
		)
	}, 30_000)

	it('reuses cached control materials across identical inputs and invalidates on any source change', async () => {
		const directory = await minimalFixture()
		const file = resolve(directory, 'counter.ts')
		const cacheDir = resolve(directory, '.pluxel/plugin-artifacts/control')
		const generate = () =>
			generatePluginControl({
				root: directory,
				cacheDir,
				definitions: [{ moduleId: file, className: 'Counter', definition }],
			})
		const cold = await generate()
		const warm = await generate()
		expect(warm.snapshot).toBe(cold.snapshot)
		expect(warm.files).toEqual(cold.files)

		const original = await readFile(file, 'utf8')
		await writeFile(file, `${original}\nexport type ExtraMarker = string\n`)
		const invalidated = await generate()
		expect(invalidated.inputs[file]).not.toBe(cold.inputs[file])

		// Creating a new file that shadows a previously resolved directory index must invalidate.
		const shadowRoot = await minimalFixture()
		const shadowCacheDir = resolve(shadowRoot, '.pluxel/plugin-artifacts/control')
		await mkdir(resolve(shadowRoot, 'helper'), { recursive: true })
		await writeFile(resolve(shadowRoot, 'helper/index.ts'), 'export type Mode = "v1"\n')
		await writeFile(
			resolve(shadowRoot, 'counter.ts'),
			`${await readFile(resolve(shadowRoot, 'counter.ts'), 'utf8')}\nimport type { Mode } from './helper'\nexport type CounterMode = Mode\n`,
		)
		const shadowFile = resolve(shadowRoot, 'counter.ts')
		const firstShadow = await generatePluginControl({
			root: shadowRoot,
			cacheDir: shadowCacheDir,
			definitions: [{ moduleId: shadowFile, className: 'Counter', definition }],
		})
		expect(firstShadow.inputs[resolve(shadowRoot, 'helper/index.ts')]).toBeDefined()
		await writeFile(resolve(shadowRoot, 'helper.ts'), 'export type Mode = "v2"\n')
		const secondShadow = await generatePluginControl({
			root: shadowRoot,
			cacheDir: shadowCacheDir,
			definitions: [{ moduleId: shadowFile, className: 'Counter', definition }],
		})
		expect(secondShadow.inputs[resolve(shadowRoot, 'helper.ts')]).toBeDefined()
		expect(secondShadow.inputs[resolve(shadowRoot, 'helper/index.ts')]).toBeUndefined()
	}, 30_000)

	it('preserves stripped source lib directives and UMD global-only declarations in the declaration graph', async () => {
		const directory = await minimalFixture({
			extraCompilerOptions: { lib: ['ES2024'], target: 'ES2024' },
		})
		const umdAmbient = resolve(directory, 'umd-global.d.ts')
		await writeFile(
			umdAmbient,
			'export as namespace ControlUmdGlobal;\ndeclare interface UmdGlobalPayload { readonly tag: string }\n',
		)
		const counter = resolve(directory, 'counter.ts')
		const source = await readFile(counter, 'utf8')
		await writeFile(
			counter,
			'/// <reference lib="esnext.disposable" />\n' +
				source.replace(
					'self(): this',
					'disposeHandle(): Disposable { return { [Symbol.dispose]() {} } }\n umd(value: UmdGlobalPayload): UmdGlobalPayload { return value }\n self(): this',
				),
		)
		const generate = () =>
			generatePluginControl({
				root: directory,
				definitions: [{ moduleId: counter, className: 'Counter', definition }],
			})
		const before = await generate()
		expect(before.definitionInputs[pluginDefinitionIndexKey(definition)]).toContain(umdAmbient)
		expect(
			before.definitionInputs[pluginDefinitionIndexKey(definition)]!.some((path) =>
				path.includes('lib.esnext.disposable.d.ts'),
			),
		).toBe(true)
		await writeFile(
			umdAmbient,
			'export as namespace ControlUmdGlobal;\ndeclare interface UmdGlobalPayload { readonly tag: number }\n',
		)
		const after = await generate()
		expect(after.manifest.definitions[0]!.contracts.instance).not.toBe(
			before.manifest.definitions[0]!.contracts.instance,
		)
	}, 30_000)

	it('prefers project-local @types/node when tsconfig omits explicit compilerOptions.types', async () => {
		const directory = await minimalFixture()
		const configPath = resolve(directory, 'tsconfig.json')
		const configured = JSON.parse(await readFile(configPath, 'utf8'))
		delete configured.compilerOptions.types
		await writeFile(configPath, JSON.stringify(configured))
		const localNodeTypes = resolve(directory, 'node_modules/@types/node')
		await mkdir(localNodeTypes, { recursive: true })
		await writeFile(
			resolve(localNodeTypes, 'package.json'),
			JSON.stringify({ name: '@types/node', version: '0.0.0-fixture', types: 'index.d.ts' }),
		)
		const localIndex = resolve(localNodeTypes, 'index.d.ts')
		await writeFile(
			localIndex,
			'declare module "node:fixture-local-types" { export interface LocalMarker { readonly ok: true } }\n',
		)
		const counter = resolve(directory, 'counter.ts')
		const source = await readFile(counter, 'utf8')
		await writeFile(
			counter,
			'import type { LocalMarker } from "node:fixture-local-types"\n' +
				source.replace(
					'self(): this',
					'marker(value: LocalMarker): LocalMarker { return value }\n self(): this',
				),
		)
		const generation = await generatePluginControl({
			root: directory,
			definitions: [{ moduleId: counter, className: 'Counter', definition }],
		})
		const nodeTypeInputs = Object.keys(generation.inputs).filter((path) =>
			path.includes('/@types/node/'),
		)
		expect(nodeTypeInputs).toContain(localIndex)
		expect(nodeTypeInputs.every((path) => path.startsWith(localNodeTypes))).toBe(true)
	}, 30_000)

	it('does not cache suppressed missing external imports across unsuppressed references in the same file', async () => {
		const { declaration, generate } = await externalTypesFixture()
		await writeFile(
			declaration,
			[
				'// @ts-ignore optional first reference',
				"type First = typeof import('control-test-electron');",
				"type Second = typeof import('control-test-electron');",
				'export interface OptionalSdk { readonly first: First; readonly second: Second }',
			].join('\n') + '\n',
		)
		await expect(generate()).rejects.toThrow(
			/Cannot resolve emitted declaration import.*control-test-electron/,
		)
	}, 30_000)

	it('tracks declaration-merged interface augmentations across ES module declaration files', async () => {
		const directory = await minimalFixture()
		const sdk = resolve(directory, 'node_modules/control-merged-sdk')
		await mkdir(sdk, { recursive: true })
		await writeFile(
			resolve(sdk, 'package.json'),
			JSON.stringify({ name: 'control-merged-sdk', types: 'index.d.ts' }),
		)
		const baseDts = resolve(sdk, 'base.d.ts')
		const augmentDts = resolve(sdk, 'augment.d.ts')
		const extraDts = resolve(sdk, 'extra.d.ts')
		await writeFile(
			resolve(sdk, 'index.d.ts'),
			"export { Widget } from './base.js'\nimport './augment.js'\n",
		)
		await writeFile(baseDts, 'export interface Widget { readonly id: string }\n')
		await writeFile(extraDts, 'export interface Extra { readonly version: 1 }\n')
		await writeFile(
			augmentDts,
			"import type { Extra } from './extra.js'\ndeclare module './base.js' { interface Widget { readonly extra: Extra } }\n",
		)
		const counter = resolve(directory, 'counter.ts')
		const source = await readFile(counter, 'utf8')
		await writeFile(
			counter,
			"import type { Widget } from 'control-merged-sdk'\n" +
				source.replace(
					'self(): this',
					'widget(value: Widget): Widget { return value }\n self(): this',
				),
		)
		const generate = () =>
			generatePluginControl({
				root: directory,
				definitions: [{ moduleId: counter, className: 'Counter', definition }],
			})
		const before = await generate()
		expect(before.definitionInputs[pluginDefinitionIndexKey(definition)]).toContain(extraDts)
		await writeFile(extraDts, 'export interface Extra { readonly version: 2 }\n')
		const after = await generate()
		expect(after.manifest.definitions[0]!.contracts.instance).not.toBe(
			before.manifest.definitions[0]!.contracts.instance,
		)
	}, 30_000)

	it('emits format 5 forkable metadata, hashes forkable changes, and preserves ServiceAccess on restricted service instances', async () => {
		const directory = await minimalFixture()
		const counter = resolve(directory, 'counter.ts')
		const servicesFile = resolve(directory, 'services.ts')
		await writeFile(
			servicesFile,
			`export class OwnerVault {
 static readonly access = 'owner' as const
 read(key: string): string { return key }
}
export class RootAdmin {
 static readonly access = 'root' as const
 status(): boolean { return true }
}
export class PublicClock {
 now(): number { return 0 }
}
`,
		)
		const services = [
			{
				moduleId: servicesFile,
				className: 'OwnerVault',
				access: 'owner' as const,
				definition: {
					entry: { kind: 'source-entry' as const, sourceSpace: 'app', path: 'services.ts' },
					exportName: 'OwnerVault',
				},
			},
			{
				moduleId: servicesFile,
				className: 'RootAdmin',
				access: 'root' as const,
				definition: {
					entry: { kind: 'source-entry' as const, sourceSpace: 'app', path: 'services.ts' },
					exportName: 'RootAdmin',
				},
			},
			{
				moduleId: servicesFile,
				className: 'PublicClock',
				access: 'all' as const,
				definition: {
					entry: { kind: 'source-entry' as const, sourceSpace: 'app', path: 'services.ts' },
					exportName: 'PublicClock',
				},
			},
		]
		const generate = () =>
			generatePluginControl({
				root: directory,
				definitions: [{ moduleId: counter, className: 'Counter', definition }],
				services,
			})
		const nonForkable = await generate()
		expect(nonForkable.format).toBe(5)
		expect(nonForkable.manifest.format).toBe(5)
		expect(nonForkable.manifest.definitions[0]!.forkable).toBe(false)
		expect(nonForkable.files['index.mjs']).toContain('"forkable":false,"format":3')
		expect(nonForkable.files['index.d.mts']).toContain(
			'PluginDescriptor<CounterConfigInput, CounterConfigOutput, CounterInstance, false>',
		)
		expect(nonForkable.files['index.d.mts']).toContain(
			"import type { SERVICE_ACCESS, ServiceDefinition } from '@pluxel/core'",
		)
		expect(nonForkable.files['index.d.mts']).toMatch(
			/export type OwnerVaultInstance = import\("[^"]+"\)\.OwnerVault & \{ readonly \[SERVICE_ACCESS\]\?: "owner" \}/,
		)
		expect(nonForkable.files['index.d.mts']).toMatch(
			/export type RootAdminInstance = import\("[^"]+"\)\.RootAdmin & \{ readonly \[SERVICE_ACCESS\]\?: "root" \}/,
		)
		expect(nonForkable.files['index.d.mts']).toMatch(
			/export type PublicClockInstance = import\("[^"]+"\)\.PublicClock\n/,
		)

		// Verify openControl().inspectService() does not leak the phantom [SERVICE_ACCESS] brand.
		const consumer = resolve(directory, 'consumer')
		await mkdir(consumer)
		for (const [path, text] of Object.entries(nonForkable.files)) {
			const target = resolve(consumer, path)
			await mkdir(dirname(target), { recursive: true })
			await writeFile(target, text)
		}
		using catalog = await openControl(consumer)
		const inspectedOwner = await catalog.inspectService(services[0]!.definition)
		expect(inspectedOwner.members.map((m) => m.name)).toEqual(['read'])

		// Flipping forkable to true updates manifest, descriptor format, types, and contracts.instance hash.
		await writeFile(
			counter,
			`import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
@Plugin()
export class Counter extends BasePlugin {
 static readonly [PLUXEL_SPEC] = { forkable: true } as const
 private brand = 0
 self(): this { this.brand++; return this }
}
`,
		)
		const forkable = await generate()
		expect(forkable.manifest.definitions[0]!.forkable).toBe(true)
		expect(forkable.files['index.mjs']).toContain('"forkable":true,"format":3')
		expect(forkable.files['index.d.mts']).toContain(
			'PluginDescriptor<CounterConfigInput, CounterConfigOutput, CounterInstance, true>',
		)
		expect(forkable.manifest.definitions[0]!.contracts.instance).not.toBe(
			nonForkable.manifest.definitions[0]!.contracts.instance,
		)
	}, 30_000)
})
