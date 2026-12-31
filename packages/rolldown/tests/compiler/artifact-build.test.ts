import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createFixture } from 'fs-fixture'
import { rolldown } from 'rolldown'
import { describe, expect, it, vi } from 'vitest'
import {
	WORKBENCH_CONTENT_ARTIFACT_FILE,
	createWorkbenchContentSet,
	serializeWorkbenchContentSet,
} from '@pluxel/core/internal'
import { artifactBuildPlugin } from '../../src/artifacts/build-plugin.ts'
import { databaseMigrationsPlugin } from '../../src/database/vite-plugin.ts'
import { readWorkbenchFederationDeploymentInventory } from '../../src/workbench/artifact.ts'
import { readWorkbenchContentDeploymentInventory } from '../../src/workbench/content-artifact.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
	const fs = await importOriginal<typeof import('node:fs/promises')>()
	return { ...fs, cp: vi.fn(fs.cp) }
})

describe('artifactBuildPlugin', () => {
	it('preserves native Drizzle schemas without generating SQL artifacts', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ name: 'drizzle-consumer', type: 'module' }),
			'src/index.ts': `import { pgTable, text } from 'drizzle-orm/pg-core'
export const items = pgTable('items', { id: text('id').primaryKey() })`,
		})
		const bundle = await rolldown({
			input: join(fixture.path, 'src/index.ts'),
			external: ['drizzle-orm/pg-core'],
			plugins: [artifactBuildPlugin({ root: fixture.path, workbench: false })],
		})
		try {
			await bundle.write({ dir: join(fixture.path, 'dist'), format: 'esm' })
			const source = await readFile(join(fixture.path, 'dist/index.js'), 'utf8')
			expect(source).toContain('drizzle-orm/pg-core')
			expect(source).not.toContain('development')
			expect(source).not.toContain('migrations')
			await expect(readdir(join(fixture.path, 'dist/database'))).rejects.toMatchObject({
				code: 'ENOENT',
			})
		} finally {
			await bundle.close()
		}
	})

	it('atomically emits the host-owned deployment inventory from canonical compilations', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ name: 'workbench-inventory-fixture', type: 'module' }),
		})
		const compilations = vi.fn(async () => [])
		const contentCompilations = vi.fn(async () => [])
		const plugin = artifactBuildPlugin({
			root: fixture.path,
			buildDir: 'dist',
			workbench: { compilations, contentCompilations },
		})
		const writeBundle = plugin.writeBundle as (() => Promise<void>) | undefined
		await writeBundle?.call({})

		expect(compilations).toHaveBeenCalledOnce()
		expect(contentCompilations).toHaveBeenCalledOnce()
		await expect(
			readWorkbenchFederationDeploymentInventory(join(fixture.path, 'dist')),
		).resolves.toEqual({
			version: 1,
			profile: 1,
			buildContract: 3,
			producers: [],
		})
		await expect(
			readWorkbenchContentDeploymentInventory(join(fixture.path, 'dist/workbench')),
		).resolves.toEqual({ version: 1, entries: [] })
	})

	it('publishes a content-only immutable artifact without creating an MF producer', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({
				name: 'workbench-content-artifact-fixture',
				type: 'module',
			}),
		})
		const definition = {
			entry: { kind: 'package-root', packageName: '@example/content-only' },
			exportName: 'ContentOnlyPlugin',
		} as const
		const contentSet = createWorkbenchContentSet({
			definition,
			entries: [
				{
					key: 'guide',
					content: {
						version: 1,
						kind: 'workbench-content',
						slots: [],
						document: {
							version: 1,
							blocks: [
								{
									type: 'heading',
									level: 1,
									anchor: 'guide',
									children: [{ type: 'text', value: 'Guide' }],
								},
							],
						},
					},
				},
			],
		})
		const serialized = serializeWorkbenchContentSet(contentSet)
		const bytes = new TextEncoder().encode(serialized)
		const digest = createHash('sha256').update(bytes).digest('hex')
		const contentCompilations = vi.fn(async () => [
			{ contentSet, digest, bytes, root: fixture.path, sources: [] },
		])
		const compilations = vi.fn(async () => [])
		const plugin = artifactBuildPlugin({
			root: fixture.path,
			buildDir: 'dist',
			workbench: { compilations, contentCompilations },
		})
		const writeBundle = plugin.writeBundle as (() => Promise<void>) | undefined
		await writeBundle?.call({})

		const inventory = await readWorkbenchContentDeploymentInventory(
			join(fixture.path, 'dist/workbench'),
		)
		expect(inventory.entries).toHaveLength(1)
		expect(inventory.entries[0]).toMatchObject({ definition, digest })
		await expect(
			readFile(
				join(
					fixture.path,
					'dist/workbench',
					inventory.entries[0]!.artifactRoot,
					WORKBENCH_CONTENT_ARTIFACT_FILE,
				),
				'utf-8',
			),
		).resolves.toBe(serialized)
		const files = await readdir(join(fixture.path, 'dist/workbench'), { recursive: true })
		expect(files).not.toContain('mf-manifest.json')
		expect(files).not.toContain('remoteEntry.js')
		expect(compilations).toHaveBeenCalledOnce()
		expect(contentCompilations).toHaveBeenCalledOnce()
	})

	it('does not request or publish Content artifacts when Workbench is disabled', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ name: 'workbench-disabled-fixture', type: 'module' }),
		})
		const plugin = artifactBuildPlugin({
			root: fixture.path,
			buildDir: 'dist',
			workbench: false,
		})
		const writeBundle = plugin.writeBundle as (() => Promise<void>) | undefined
		await writeBundle?.call({})
		await expect(readdir(join(fixture.path, 'dist/workbench'))).rejects.toMatchObject({
			code: 'ENOENT',
		})
	})

	it.each(['postgresql', 'sqlite'] as const)(
		'embeds checked %s migrations in the published plugin',
		async (dialect) => {
			const entry = dialect === 'sqlite' ? 'sqlite' : 'pg'
			const define = dialect === 'sqlite' ? 'defineSqliteDatabase' : 'definePgDatabase'
			const migration = 'CREATE TABLE items (id text PRIMARY KEY)'
			const checksum = createHash('sha256')
				.update(migration + '\n')
				.digest('hex')
			await using fixture = await createFixture({
				'package.json': JSON.stringify({ name: 'database-fixture', type: 'module' }),
				'node_modules/@pluxel/services/package.json': JSON.stringify({
					name: '@pluxel/services',
					type: 'module',
					exports: { [`./${entry}`]: './database.js' },
				}),
				'node_modules/@pluxel/services/database.js': `export const ${define} = (definition, artifact) => ({ definition, artifact })`,
				'src/index.ts': `import * as dialect from '@pluxel/services/${entry}'\nexport const database = dialect.${define}(({ schema: {} }), /* trailing comma */)\n`,
				'drizzle/0000_initial.sql': `${migration}\n`,
				'drizzle/meta/0000_snapshot.json': '{"id":"original snapshot"}',
				'drizzle/pluxel-migrations.json': JSON.stringify({ lineage: 'main' }),
				'drizzle/meta/_journal.json': JSON.stringify({
					dialect,
					entries: [{ idx: 0, tag: '0000_initial', when: 1, breakpoints: true }],
				}),
			})
			const bundle = await rolldown({
				input: `${fixture.path}/src/index.ts`,
				external: [`@pluxel/services/${entry}`],
				plugins: [
					artifactBuildPlugin({ root: fixture.path, buildDir: 'dist' }),
					{
						name: 'edit-sql-after-source-transform',
						async generateBundle() {
							await writeFile(join(fixture.path, 'drizzle/0000_initial.sql'), 'SELECT 2;')
							await writeFile(
								join(fixture.path, 'drizzle/meta/0000_snapshot.json'),
								'{"id":"changed"}',
							)
						},
					},
				],
			})
			await bundle.write({ dir: `${fixture.path}/dist`, format: 'esm' })
			await bundle.close()

			const server = await readFile(`${fixture.path}/dist/index.js`, 'utf8')
			expect(server).toContain('main')
			expect(server).toContain(checksum)
			expect(server).toContain(migration)
			const built = await import(pathToFileURL(join(fixture.path, 'dist/index.js')).href)
			expect(built.database).toMatchObject({
				definition: { schema: {} },
				artifact: {
					lineage: 'main',
					migrations: [{ folderMillis: 1, hash: checksum, bps: true, sql: [migration + '\n'] }],
				},
			})
			await expect(
				readFile(`${fixture.path}/dist/database/migrations/0000_initial.sql`, 'utf8'),
			).resolves.toBe(`${migration}\n`)
			expect(
				await readFile(
					join(fixture.path, 'dist/database/migrations/meta/0000_snapshot.json'),
					'utf8',
				),
			).toBe('{"id":"original snapshot"}')
		},
	)

	it('rejects parallel database declarations from the same package', async () => {
		const declaration =
			"import { definePgDatabase } from '@pluxel/services/pg'\nexport const db = definePgDatabase({ schema: {} })"
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ name: 'duplicate-db', type: 'module' }),
			'first.ts': declaration,
			'second.ts': declaration,
			'drizzle/pluxel-migrations.json': JSON.stringify({ lineage: 'main' }),
			'drizzle/0000_initial.sql': 'SELECT 1;',
			'drizzle/meta/_journal.json': JSON.stringify({
				dialect: 'postgresql',
				entries: [{ idx: 0, tag: '0000_initial', when: 1, breakpoints: true }],
			}),
		})
		const bundle = await rolldown({
			input: [join(fixture.path, 'first.ts'), join(fixture.path, 'second.ts')],
			external: ['@pluxel/services/pg'],
			plugins: [artifactBuildPlugin({ root: fixture.path })],
		})
		try {
			await expect(bundle.generate({ format: 'esm' })).rejects.toThrow('declares databases in both')
		} finally {
			await bundle.close()
		}
	})

	it('builds reset-on-schema-change without a checked-in migration directory', async () => {
		const root = await mkdtemp(join(tmpdir(), 'pluxel-database-reset-build-test-'))
		await mkdir(join(root, 'src'), { recursive: true })
		await mkdir(join(root, 'node_modules'), { recursive: true })
		await symlink(
			fileURLToPath(new URL('../../../services/node_modules/drizzle-orm/', import.meta.url)),
			join(root, 'node_modules/drizzle-orm'),
			'dir',
		)
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({ name: 'reset-database-fixture', type: 'module' }),
			'utf8',
		)
		await mkdir(join(root, 'node_modules/@pluxel/services'), { recursive: true })
		await writeFile(
			join(root, 'node_modules/@pluxel/services/package.json'),
			JSON.stringify({
				name: '@pluxel/services',
				type: 'module',
				exports: { './pg': './pg.js' },
			}),
			'utf8',
		)
		await writeFile(
			join(root, 'node_modules/@pluxel/services/pg.js'),
			'export const definePgDatabase = (input) => input\n',
			'utf8',
		)
		await writeFile(
			join(root, 'src/index.ts'),
			[
				"import { pgTable, text } from 'drizzle-orm/pg-core'",
				"import { definePgDatabase } from '@pluxel/services/pg'",
				"export const items = pgTable('items', { id: text('id').primaryKey() })",
				"export const database = definePgDatabase({ schema: { items }, evolution: 'reset-on-schema-change' })",
			].join('\n'),
			'utf8',
		)

		try {
			const bundle = await rolldown({
				input: join(root, 'src/index.ts'),
				external: ['@pluxel/services/pg', 'drizzle-orm/pg-core'],
				plugins: [artifactBuildPlugin({ root, buildDir: 'dist' })],
			})
			await bundle.write({ dir: join(root, 'dist'), format: 'esm' })
			await bundle.close()

			const server = await readFile(join(root, 'dist/index.js'), 'utf8')
			expect(server).toContain('reset-on-schema-change')
			expect(server).toMatch(/reset-[a-f0-9]{40}/)
			const manifest = JSON.parse(
				await readFile(join(root, 'dist/database/migrations/pluxel-migrations.json'), 'utf8'),
			) as { lineage: string }
			expect(Object.keys(manifest)).toEqual(['lineage'])
			await expect(
				readFile(join(root, 'dist/database/migrations/meta/_journal.json'), 'utf8'),
			).resolves.toContain('0000_baseline')
			expect(server).toContain(manifest.lineage)
			await expect(
				readFile(join(root, 'dist/database/migrations/0000_baseline.sql'), 'utf8'),
			).resolves.toContain('CREATE TABLE "items"')
		} finally {
			await rm(root, { recursive: true, force: true })
		}
	})

	it('injects the generated reset baseline in the Vite server source transform', async () => {
		const root = await mkdtemp(join(tmpdir(), 'pluxel-database-reset-source-test-'))
		await mkdir(join(root, 'src'), { recursive: true })
		await mkdir(join(root, 'node_modules'), { recursive: true })
		await symlink(
			fileURLToPath(new URL('../../../services/node_modules/drizzle-orm/', import.meta.url)),
			join(root, 'node_modules/drizzle-orm'),
			'dir',
		)
		await mkdir(join(root, 'node_modules/@pluxel/services'), { recursive: true })
		await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8')
		await writeFile(
			join(root, 'node_modules/@pluxel/services/package.json'),
			JSON.stringify({
				name: '@pluxel/services',
				type: 'module',
				exports: { './pg': './pg.js' },
			}),
			'utf8',
		)
		await writeFile(
			join(root, 'node_modules/@pluxel/services/pg.js'),
			'export const definePgDatabase = (input) => input\n',
			'utf8',
		)
		await writeFile(
			join(root, 'src/index.ts'),
			[
				"import { pgTable, text } from 'drizzle-orm/pg-core'",
				"import { definePgDatabase } from '@pluxel/services/pg'",
				"export const items = pgTable('items', { id: text('id').primaryKey() })",
				"export const database = definePgDatabase({ schema: { items }, evolution: 'reset-on-schema-change' })",
			].join('\n'),
			'utf8',
		)

		try {
			const bundle = await rolldown({
				input: join(root, 'src/index.ts'),
				external: ['@pluxel/services/pg', 'drizzle-orm/pg-core'],
				plugins: [databaseMigrationsPlugin({ root })],
			})
			await bundle.write({ dir: join(root, 'dist'), format: 'esm' })
			await bundle.close()

			const server = await readFile(join(root, 'dist/index.js'), 'utf8')
			expect(server).toContain('reset-on-schema-change')
			expect(server).toMatch(/reset-[a-f0-9]{40}/)
			expect(server).toContain('CREATE TABLE')
			await expect(
				readFile(join(root, 'dist/database/migrations/pluxel-migrations.json'), 'utf8'),
			).rejects.toMatchObject({ code: 'ENOENT' })
		} finally {
			await rm(root, { recursive: true, force: true })
		}
	})

	it('cold builds a worker-only catalog and republishes the artifact after a translation edit', async () => {
		const manifest = JSON.stringify({
			name: 'worker-artifacts',
			type: 'module',
			imports: {
				'#i18n': './.pluxel/i18n/index.js',
				'#i18n/messages': './.pluxel/i18n/messages.js',
			},
		})
		await using fixture = await createFixture({
			'package.json': manifest,
			'project.inlang/settings.json': JSON.stringify({
				baseLocale: 'en',
				locales: ['en'],
				modules: [fileURLToPath(import.meta.resolve('@inlang/plugin-message-format'))],
				'plugin.inlang.messageFormat': { pathPattern: './messages/{locale}.json' },
			}),
			'messages/en.json': '{"value":"Double: {result}"}',
			'src/index.ts': `import { defineNodeModule } from '@pluxel/services/node'
import { defineWorkerTask } from '@pluxel/services/workers'
export const task = defineNodeModule({ moduleUrl: import.meta.url, entry: './task.ts' })
export const worker = defineWorkerTask<number, string>({ moduleUrl: import.meta.url, entry: './worker.ts' })
`,
			'src/task.ts': 'export const answer = 42\n',
			'src/worker.ts':
				"import { value } from '#i18n/messages'; export default (input: number) => value({ result: input * 2 })",
		})
		async function build() {
			const bundle = await rolldown({
				input: join(fixture.path, 'src/index.ts'),
				external: ['@pluxel/services/node', '@pluxel/services/workers'],
				plugins: [
					artifactBuildPlugin({
						root: fixture.path,
						buildDir: 'dist',
						workbench: false,
						node: { minify: false },
					}),
				],
			})
			try {
				await bundle.write({ dir: join(fixture.path, 'dist'), format: 'esm' })
			} finally {
				await bundle.close()
			}
		}
		await build()

		const server = await readFile(join(fixture.path, 'dist/index.js'), 'utf8')
		const taskKey = server.match(
			/defineNodeModule\(\{\s*moduleUrl:\s*import\.meta\.url,\s*entry:\s*['"]\.\/task\.ts['"]\s*\},\s*['"](node-[a-f\d]{16})/,
		)?.[1]
		const workerKey = server.match(
			/defineWorkerTask\(\{\s*moduleUrl:\s*import\.meta\.url,\s*entry:\s*['"]\.\/worker\.ts['"]\s*\},\s*['"](node-[a-f\d]{16})/,
		)?.[1]
		expect(taskKey).toBeDefined()
		expect(workerKey).toBeDefined()
		expect(taskKey).not.toBe(workerKey)

		const output = join(fixture.path, 'dist/artifacts/node')
		const task = await import(pathToFileURL(join(output, `${taskKey}.mjs`)).href)
		const worker = await import(pathToFileURL(join(output, `${workerKey}.mjs`)).href)
		expect(task.answer).toBe(42)
		expect(worker.default(21)).toBe('Double: 42')
		await writeFile(join(fixture.path, 'messages/en.json'), '{"value":"Updated: {result}"}')
		await build()
		const next = await import(pathToFileURL(join(output, `${workerKey}.mjs`)).href + '?updated')
		expect(next.default(21)).toBe('Updated: 42')
		const cache = join(fixture.path, '.pluxel/plugin-artifacts/node')
		expect(await readdir(join(cache, workerKey!))).toHaveLength(2)
		expect(await readdir(join(cache, taskKey!))).toHaveLength(1)
		expect(await readFile(join(fixture.path, 'package.json'), 'utf8')).toBe(manifest)
	})

	it('rebuilds native ownership for standalone and loads after relocation without the source package', async () => {
		const nativeManifest = JSON.stringify({
			name: 'fake-native',
			version: '1.0.0',
			main: 'index.js',
			napi: { binaryName: 'fake' },
		})
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ name: 'source-plugin', dependencies: { wrapper: '1.0.0' } }),
			'src/index.ts':
				"import { defineWorkerTask } from '@pluxel/services/workers'\nexport const task = defineWorkerTask({ moduleUrl: import.meta.url, entry: './worker.ts' })\n",
			'src/worker.ts': "import value from 'wrapper'\nexport default () => value\n",
			'node_modules/wrapper/package.json': JSON.stringify({
				name: 'wrapper',
				main: 'index.js',
				dependencies: { 'fake-native': '1.0.0' },
			}),
			'node_modules/wrapper/index.js': "import native from 'fake-native'; export default native\n",
			'node_modules/wrapper/node_modules/fake-native/package.json': nativeManifest,
			'node_modules/wrapper/node_modules/fake-native/index.js': 'module.exports = 7\n',
		})
		await using relocated = await createFixture({
			'package.json': JSON.stringify({ name: 'standalone-app' }),
			'node_modules/fake-native/package.json': nativeManifest,
			'node_modules/fake-native/index.js': 'module.exports = 42\n',
		})
		const messages: string[] = []
		const publish = async (nativeDependencyRoot?: string) => {
			const bundle = await rolldown({
				input: `${fixture.path}/src/index.ts`,
				external: ['@pluxel/services/workers'],
				plugins: [
					artifactBuildPlugin({
						root: fixture.path,
						buildDir: 'dist',
						workbench: false,
						log: (message) => messages.push(message),
						node: { minify: false, nativeDependencyRoot },
					}),
				],
			})
			try {
				await bundle.write({ dir: `${fixture.path}/dist`, format: 'esm' })
			} finally {
				await bundle.close()
			}
		}
		await publish()
		await publish(`${fixture.path}/dist`)
		expect(messages.filter((message) => message.includes('[node-module] build '))).toHaveLength(2)
		const artifacts = await readdir(`${fixture.path}/dist/artifacts/node`)
		const artifact = artifacts.find((name) => name.endsWith('.mjs'))!
		await cp(`${fixture.path}/dist/artifacts`, `${relocated.path}/artifacts`, { recursive: true })
		await rm(`${fixture.path}/node_modules`, { recursive: true })
		const output = await readFile(`${relocated.path}/artifacts/node/${artifact}`, 'utf8')
		expect(output).not.toContain(fixture.path)
		const task = await import(pathToFileURL(`${relocated.path}/artifacts/node/${artifact}`).href)
		expect(task.default()).toBe(42)
	})

	it('publishes artifacts and native residuals for every concurrent deployment', async () => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ dependencies: { 'fake-native': '1.0.0' } }),
			'src/index.ts':
				"import { defineWorkerTask } from '@pluxel/services/workers'\nexport const task = defineWorkerTask({ moduleUrl: import.meta.url, entry: './worker.ts' })\n",
			'src/worker.ts': "import native from 'fake-native'\nexport default () => native\n",
			'node_modules/fake-native/package.json': JSON.stringify({
				name: 'fake-native',
				version: '1.0.0',
				main: 'index.js',
				napi: { binaryName: 'fake' },
			}),
			'node_modules/fake-native/index.js': 'module.exports = 42\n',
		})
		const messages: string[] = []
		const publish = async (buildDir: string) => {
			const residuals: Array<{ name: string; entry: string }> = []
			const bundle = await rolldown({
				input: `${fixture.path}/src/index.ts`,
				external: ['@pluxel/services/node', '@pluxel/services/workers'],
				plugins: [
					artifactBuildPlugin({
						root: fixture.path,
						buildDir,
						workbench: false,
						log: (message) => messages.push(message),
						node: {
							minify: false,
							onNativeResidual(name, entry) {
								residuals.push({ name, entry })
							},
						},
					}),
				],
			})
			try {
				await bundle.write({ dir: `${fixture.path}/${buildDir}`, format: 'esm' })
			} finally {
				await bundle.close()
			}
			expect(residuals).toEqual([
				expect.objectContaining({
					name: 'fake-native',
					entry: expect.stringContaining('index.js'),
				}),
			])
			const files = await readdir(join(fixture.path, buildDir, 'artifacts/node'))
			const artifacts = files.filter((file) => file.endsWith('.mjs'))
			expect(artifacts).toHaveLength(1)
			const task = await import(
				pathToFileURL(join(fixture.path, buildDir, 'artifacts/node', artifacts[0]!)).href
			)
			expect(task.default()).toBe(42)
		}
		const { cp: copyFile } =
			await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
		const blocked = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		vi.mocked(cp).mockImplementation(async (source, target, options) => {
			if (
				String(target).includes('/dist-slow/artifacts/node/') &&
				String(source).includes('/.pluxel/plugin-artifacts/node/')
			) {
				blocked.resolve()
				await release.promise
			}
			return copyFile(source, target, options)
		})
		const slow = publish('dist-slow')
		try {
			await Promise.race([
				blocked.promise,
				slow.then(() => {
					throw new Error('Slow publication did not reach its gate')
				}),
			])
			// This same-layout consumer finishes first, but must not release the slow consumer's lease.
			await publish('dist-fast')
			// Exceed the cache's retained revision count while the oldest bytes are still in use.
			for (const buildDir of ['nested/dist-c', 'one/two/dist-d', 'one/two/three/dist-e']) {
				await publish(buildDir)
			}
		} finally {
			release.resolve()
			try {
				await slow
			} finally {
				vi.mocked(cp).mockImplementation(copyFile)
			}
		}
		expect(messages.filter((message) => message.startsWith('[node-module] build '))).toHaveLength(4)
	})
})
