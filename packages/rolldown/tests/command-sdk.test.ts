import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire, findPackageJSON } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { rolldown } from 'rolldown'
import { API } from 'typescript/unstable/sync'
import { expect, it } from 'vitest'
import { createCommandSdkPlugin } from '../src/commands/sdk'

const exec = promisify(execFile)
const require = createRequire(import.meta.url)
const capnweb = dirname(
	findPackageJSON('capnweb', new URL('../../commands/package.json', import.meta.url))!,
)

it('builds declarations and a matching static manifest for a Cap’n Web-only consumer', async () => {
	const temporary = await mkdtemp(resolve(tmpdir(), 'test-command-sdk-'))
	const application = resolve(temporary, 'application')
	const consumer = resolve(temporary, 'consumer')
	try {
		await mkdir(resolve(application, 'node_modules', '@pluxel'), { recursive: true })
		await Promise.all([
			...['commands', 'core'].map((name) =>
				symlink(
					fileURLToPath(new URL(`../../${name}`, import.meta.url)),
					resolve(application, 'node_modules', '@pluxel', name),
					'junction',
				),
			),
			symlink(capnweb, resolve(application, 'node_modules', 'capnweb'), 'junction'),
			writeFile(resolve(application, 'package.json'), JSON.stringify({ type: 'module' })),
			writeFile(resolve(application, 'entry.mjs'), "throw new Error('Host boot must not run')"),
			writeFile(
				resolve(application, 'contract.ts'),
				`import { BasePlugin, Plugin } from '@pluxel/core'
import { TaggedError } from '@pluxel/core/better-result'
import { Type, type Static } from '@pluxel/commands/typebox'
import { defineCommandApi, defineCallContext, defineCommandSpec, definePluginCommands } from '@pluxel/commands/pluxel'

@Plugin()
export class Reports extends BasePlugin {
	private readonly instance = (() => { throw new Error('Plugin constructor must not run') })()
}
class UnknownProject extends TaggedError('unknown_project')<{
	/** Unrecognized project key. */
	readonly project: string
	readonly message: string
}> {
	override readonly name = 'UnknownProject'
	readonly code = 'unknown_project'
}

const query = Type.Object({
	/** Project identifier in the external catalog. */
	project: Type.Union([Type.Literal('alpha'), Type.Literal('beta')]),
	note: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	limit: Type.Transform(Type.String()).Decode(Number).Encode(String),
	filters: Type.Optional(Type.Record(Type.String(), Type.Boolean())),
})
/** Query that identifies the requested report. */
export type ReportQuery = Static<typeof query>

const result = Type.Recursive((self) => Type.Object({
	items: Type.Array(Type.String()),
	ready: Type.Boolean(),
	related: Type.Optional(Type.Array(self)),
}))

const locale = defineCallContext<string>('report.locale')
const commands = definePluginCommands(Reports, {
	read: defineCommandSpec({
		description: 'Read a report.',
		input: query,
		output: result,
		context: { locale },
		cli: { positionals: ['project'] },
		errors: [UnknownProject],
	}),
})
export const appApi = defineCommandApi({
	read: commands.read,
	admin: { regional: { reports: commands } },
	standard: { read: commands.read },
})
`,
			),
		])
		const outputRoot = resolve(application, 'dist')
		const build = async () => {
			const bundle = await rolldown({
				cwd: application,
				input: resolve(application, 'entry.mjs'),
				plugins: [
					createCommandSdkPlugin({ root: application, entry: 'contract.ts', exportName: 'appApi' }),
				],
			})
			try {
				await bundle.write({ dir: outputRoot, format: 'esm' })
			} finally {
				await bundle.close()
			}
		}
		await build()
		const [sdk, manifest] = await Promise.all([
			readFile(resolve(outputRoot, 'commands.d.mts'), 'utf8'),
			readFile(resolve(outputRoot, 'commands.json'), 'utf8').then(JSON.parse),
		])
		expect(manifest).toMatchObject({
			schemaVersion: 4,
			digest: expect.stringMatching(/^[0-9a-f]{64}$/),
			commands: [
				{ path: ['admin', 'regional', 'reports', 'read'], requiredContexts: ['report.locale'] },
				{ path: ['read'], requiredContexts: ['report.locale'] },
				{ path: ['standard', 'read'], requiredContexts: ['report.locale'] },
			],
		})
		expect(manifest.commands[0].inputSchema.properties.filters).toMatchObject({
			type: 'object',
			additionalProperties: { type: 'boolean' },
		})
		expect(sdk).toMatch(/"ready": boolean/)
		expect(sdk).toMatch(/\[key: string\]: boolean/)
		expect(sdk).toContain('type ReportQuery')
		expect(sdk).toContain('Query that identifies the requested report.')
		expect(sdk).toContain('Project identifier in the external catalog.')
		expect(sdk).toContain('Unrecognized project key.')
		expect(sdk).not.toContain('@pluxel')
		expect(sdk).not.toContain('@sinclair/typebox')
		const consumerCode = `import { newHttpBatchRpcSession } from 'capnweb'
using api = newHttpBatchRpcSession<AppCommands>('https://reports.example')
const result = await api.admin.regional.reports.read({ project: 'alpha', note: null, limit: '4', filters: { include: true } })
const related: string | undefined = result.related?.[0]?.items[0]
await api.standard.read({ project: 'beta', limit: '4' })
// @ts-expect-error Only the two public projects can be selected
await api.standard.read({ project: 'offline', limit: '4' })
// @ts-expect-error Optional note must be omitted or carry a wire value
await api.standard.read({ project: 'alpha', note: undefined, limit: '4' })
// @ts-expect-error The remote input carries the encoded string, not the decoded number
await api.standard.read({ project: 'alpha', limit: 4 })
await api.read({ project: 'alpha', limit: '4' })
// @ts-expect-error Dictionary entries carry booleans
await api.read({ project: 'alpha', limit: '4', filters: { include: 1 } })
// @ts-expect-error Output arrays are read-only
result.items.push('mutated')
declare const failure: AppCommandErrors['admin']['regional']['reports']['read']
if (failure.reason === 'unknown_project') {
	const project: string = failure.details.project
	// @ts-expect-error Internal fields do not appear on the wire
	failure.details.stack
}
`
		const sameRepo = resolve(application, 'same-repo.mts')
		const project = resolve(application, 'tsconfig.json')
		await Promise.all([
			writeFile(
				sameRepo,
				`import type { CapnwebCommandApi, CapnwebCommandErrors } from '@pluxel/commands/capnweb'
import type { appApi } from './contract.js'
type AppCommands = CapnwebCommandApi<typeof appApi>
type AppCommandErrors = CapnwebCommandErrors<typeof appApi>
${consumerCode}`,
			),
			writeFile(
				project,
				JSON.stringify({
					files: ['same-repo.mts'],
					compilerOptions: {
						module: 'ESNext',
						moduleResolution: 'Bundler',
						target: 'ESNext',
						customConditions: ['@pluxel/source'],
						experimentalDecorators: true,
						strict: true,
						exactOptionalPropertyTypes: true,
						skipLibCheck: true,
					},
				}),
			),
		])
		const checker = new API({ cwd: application })
		try {
			using snapshot = checker.updateSnapshot({ openProjects: [project] })
			const program = snapshot.getProject(project)!.program
			expect(program.getSemanticDiagnostics(sameRepo)).toEqual([])
		} finally {
			checker.close()
		}
		await mkdir(resolve(consumer, 'node_modules'), { recursive: true })
		await Promise.all([
			symlink(capnweb, resolve(consumer, 'node_modules', 'capnweb'), 'junction'),
			writeFile(resolve(consumer, 'commands.d.mts'), sdk),
			writeFile(
				resolve(consumer, 'consumer.mts'),
				`import type { AppCommands, AppCommandErrors } from './commands.mjs'
${consumerCode}`,
			),
		])
		await exec(
			process.execPath,
			[
				resolve(dirname(require.resolve('typescript/package.json')), 'bin/tsc'),
				'--module',
				'nodenext',
				'--target',
				'esnext',
				'--strict',
				'--exactOptionalPropertyTypes',
				'--skipLibCheck',
				'--noEmit',
				'consumer.mts',
			],
			{ cwd: consumer },
		)
		const contractFile = resolve(application, 'contract.ts')
		const contract = await readFile(contractFile, 'utf8')
		await writeFile(contractFile, contract + `\nexport const invalid: number = 'wrong';\n`)
		await expect(build()).rejects.toThrow(/contract\.ts:\d+:\d+ TS2322/)
		expect(await readFile(resolve(outputRoot, 'commands.d.mts'), 'utf8')).toEqual(sdk)
	} finally {
		await rm(temporary, { recursive: true, force: true })
	}
}, 30_000)

it('terminates a static contract evaluation that leaves an open handle', async () => {
	const temporary = await mkdtemp(resolve(tmpdir(), 'command-sdk-timeout-'))
	try {
		const scope = resolve(temporary, 'node_modules', '@pluxel')
		await mkdir(scope, { recursive: true })
		await Promise.all([
			symlink(
				fileURLToPath(new URL('../../commands', import.meta.url)),
				resolve(scope, 'commands'),
				'junction',
			),
			symlink(
				fileURLToPath(new URL('../../core', import.meta.url)),
				resolve(scope, 'core'),
				'junction',
			),
			symlink(capnweb, resolve(temporary, 'node_modules', 'capnweb'), 'junction'),
			writeFile(resolve(temporary, 'entry.mjs'), 'export const value = 1'),
			writeFile(
				resolve(temporary, 'contract.ts'),
				[
					"import { defineCommandApi } from '@pluxel/commands/pluxel'",
					'globalThis.setInterval(() => {}, 1000)',
					'export default defineCommandApi({})',
				].join('\n'),
			),
		])
		const bundle = await rolldown({
			cwd: temporary,
			input: resolve(temporary, 'entry.mjs'),
			plugins: [
				createCommandSdkPlugin({
					root: temporary,
					entry: 'contract.ts',
					evaluationTimeoutMs: 500,
				}),
			],
		})
		try {
			await expect(bundle.generate({ format: 'esm' })).rejects.toThrow(
				/timed out after 500ms.*open handle/i,
			)
		} finally {
			await bundle.close()
		}
	} finally {
		await rm(temporary, { recursive: true, force: true })
	}
}, 35_000)
