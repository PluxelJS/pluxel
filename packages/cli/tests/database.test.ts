import { execFile } from 'node:child_process'
import { cp, mkdir, readFile, readdir, rename, rmdir, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
	checkDatabaseMigrations,
	generateDatabaseMigrations,
	rebaseDatabaseMigrations,
} from '@pluxel/rolldown/database'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { expect, it } from 'vitest'

const exec = promisify(execFile)
const require = createRequire(import.meta.url)
const testRequire = createRequire(require.resolve('@pluxel/test/package.json'))
const servicesRequire = createRequire(testRequire.resolve('@pluxel/services/package.json'))
const bin = fileURLToPath(new URL('../bin/pluxel.mjs', import.meta.url))

it.concurrent.each(['postgresql', 'sqlite'] as const)(
	'generates, checks, and rebases %s through the public CLI and database tooling',
	async (dialect) => {
		const sqlite = dialect === 'sqlite'
		const declarationName = sqlite ? 'defineSqliteDatabase' : 'definePgDatabase'
		const table = sqlite ? 'sqliteTable' : 'pgTable'
		const schema = (
			extra = '',
		) => `import { ${declarationName} as defineSchema } from '@pluxel/services/${sqlite ? 'sqlite' : 'pg'}'
import { ${table}, text } from 'drizzle-orm/${sqlite ? 'sqlite' : 'pg'}-core'
export const items = ${table}('items', { id: text('id').primaryKey()${extra} })
export const database = defineSchema({ schema: { items } })
`
		await using fixture = await createDiskFixture({
			'package.json': JSON.stringify({
				name: 'pluxel-cli-database-fixture',
				type: 'module',
				devDependencies: { '@pluxel/cli': '*' },
			}),
			'node_modules/@pluxel/cli/package.json': JSON.stringify({
				name: '@pluxel/cli',
				type: 'module',
				bin: { pluxel: 'bin/pluxel.mjs' },
			}),
			'node_modules/@pluxel/cli/bin/pluxel.mjs': await readFile(bin, 'utf8'),
			'drizzle/README.md': 'Application migration notes',
			'src/database.ts': schema(),
			'src/example.ts': `export const example = "import { definePgDatabase } from '@pluxel/services/pg'; definePgDatabase({ schema: {} })"`,
		})
		const packages = resolve(fixture.path, 'node_modules/@pluxel')
		await mkdir(packages, { recursive: true })
		await Promise.all([
			symlink(fileURLToPath(new URL('../dist', import.meta.url)), resolve(packages, 'cli/dist')),
			symlink(
				dirname(require.resolve('@pluxel/rolldown/package.json')),
				resolve(packages, 'rolldown'),
			),
			symlink(
				dirname(testRequire.resolve('@pluxel/services/package.json')),
				resolve(packages, 'services'),
			),
			symlink(
				dirname(servicesRequire.resolve('drizzle-orm')),
				resolve(fixture.path, 'node_modules/drizzle-orm'),
			),
		])
		const env = { ...process.env }
		delete env.NODE_OPTIONS
		delete env.NODE_PATH
		const run = (...args: string[]) =>
			exec(process.execPath, [resolve(packages, 'cli/bin/pluxel.mjs'), 'database', ...args], {
				cwd: fixture.path,
				env,
				timeout: 30_000,
			})
		const generate = (options: Parameters<typeof generateDatabaseMigrations>[0] = {}) =>
			generateDatabaseMigrations({ root: fixture.path, ...options })
		const check = (options: Parameters<typeof checkDatabaseMigrations>[0] = {}) =>
			checkDatabaseMigrations({ root: fixture.path, ...options })
		const rebase = (options: Omit<Parameters<typeof rebaseDatabaseMigrations>[0], 'root'>) =>
			rebaseDatabaseMigrations({ root: fixture.path, ...options })

		const manifestPath = resolve(fixture.path, 'drizzle/pluxel-migrations.json')
		const journalPath = resolve(fixture.path, 'drizzle/meta/_journal.json')
		const manifest = async () =>
			JSON.parse(await readFile(manifestPath, 'utf8')) as { lineage: string }
		const history = async () => {
			const journal = JSON.parse(
				await readFile(resolve(fixture.path, 'drizzle/meta/_journal.json'), 'utf8'),
			) as {
				entries: { tag: string; when: number }[]
			}
			return journal.entries
		}

		const sourceFile = resolve(fixture.path, 'src/database.ts')
		if (!sqlite) {
			await verifySchemaEvaluationFailure({ sourceFile, schema, generate, manifestPath })
		}

		// Exercise real CLI subprocess wiring for generate -> check --against -> rebase in every dialect.
		await run('generate', '--name', 'initial')
		expect(await manifest()).toEqual({ lineage: 'main' })
		await expect(readFile(resolve(fixture.path, 'drizzle/README.md'), 'utf8')).resolves.toBe(
			'Application migration notes',
		)
		const initial = await history()
		expect(initial).toHaveLength(1)
		await cp(resolve(fixture.path, 'drizzle'), resolve(fixture.path, 'release'), {
			recursive: true,
		})
		const wrongTables = sqlite
			? schema().replaceAll('sqliteTable', 'pgTable').replace('sqlite-core', 'pg-core')
			: schema().replaceAll('pgTable', 'sqliteTable').replace('pg-core', 'sqlite-core')
		await writeFile(sourceFile, wrongTables)
		await expect(check()).rejects.toThrow(`table "items" does not use the ${dialect} dialect`)
		await writeFile(sourceFile, schema())
		await run('check', '--against', 'release')

		const originalJournal = await readFile(journalPath, 'utf8')
		expect(JSON.parse(originalJournal).dialect).toBe(dialect)
		await writeFile(
			journalPath,
			originalJournal.replace(`"${dialect}"`, sqlite ? '"postgresql"' : '"sqlite"'),
		)
		await expect(generate()).rejects.toThrow(`expected a ${dialect} migration journal`)
		await writeFile(journalPath, originalJournal)

		const migrationPath = resolve(fixture.path, 'drizzle', initial[0]!.tag + '.sql')
		if (!sqlite) {
			await verifyHistoryEvolutionAndConflicts({
				fixtureRoot: fixture.path,
				sourceFile,
				schema,
				originalJournal,
				journalPath,
				migrationPath,
				initial,
				generate,
				check,
				rebase,
				history,
			})
		} else {
			await writeFile(resolve(fixture.path, 'drizzle/meta/_notes.md'), 'Keep this with the sources')
		}

		await run('rebase', '--lineage', 'release-2', '--name', 'baseline')
		expect(await manifest()).toEqual({ lineage: 'release-2' })
		expect(await history()).toHaveLength(1)
		expect(await readFile(resolve(fixture.path, 'drizzle/README.md'), 'utf8')).toBe(
			'Application migration notes',
		)
		expect(await readFile(resolve(fixture.path, 'drizzle/meta/_notes.md'), 'utf8')).toBe(
			'Keep this with the sources',
		)
		await expect(readFile(migrationPath)).rejects.toMatchObject({ code: 'ENOENT' })
		if (!sqlite) {
			await verifyLegacyResetAndRootHistory({
				fixtureRoot: fixture.path,
				sourceFile,
				schema,
				check,
				rebase,
			})
		}
	},
	90_000,
)

async function verifySchemaEvaluationFailure(ctx: {
	sourceFile: string
	schema: (extra?: string) => string
	generate: (
		options?: Omit<Parameters<typeof generateDatabaseMigrations>[0], 'root'>,
	) => Promise<unknown>
	manifestPath: string
}) {
	await writeFile(ctx.sourceFile, ctx.schema() + "\nthrow new Error('schema evaluation failed')")
	await expect(ctx.generate()).rejects.toThrow('schema evaluation failed')
	await expect(readFile(ctx.manifestPath)).rejects.toMatchObject({ code: 'ENOENT' })
	await writeFile(ctx.sourceFile, ctx.schema())
}

async function verifyHistoryEvolutionAndConflicts(ctx: {
	fixtureRoot: string
	sourceFile: string
	schema: (extra?: string) => string
	originalJournal: string
	journalPath: string
	migrationPath: string
	initial: { tag: string; when: number }[]
	generate: (
		options?: Omit<Parameters<typeof generateDatabaseMigrations>[0], 'root'>,
	) => Promise<unknown>
	check: (options?: Omit<Parameters<typeof checkDatabaseMigrations>[0], 'root'>) => Promise<unknown>
	rebase: (
		options: Omit<Parameters<typeof rebaseDatabaseMigrations>[0], 'root'>,
	) => Promise<unknown>
	history: () => Promise<{ tag: string; when: number }[]>
}) {
	// Verify dialect-agnostic drift, timestamp, concurrency, rewrite, conflict, and root-history rules.
	await writeFile(ctx.sourceFile, ctx.schema(", value: text('value')"))
	await expect(ctx.check()).rejects.toThrow('schema source has unapplied drift')

	// A migration from a machine with a later clock cannot be followed by Kit's timestamp.
	const ahead = JSON.parse(ctx.originalJournal)
	ahead.entries[0].when = Date.now() + 86_400_000
	const futureJournal = JSON.stringify(ahead)
	await writeFile(ctx.journalPath, futureJournal)
	const meta = resolve(ctx.fixtureRoot, 'drizzle/meta')
	const snapshots = await readdir(meta)
	await expect(ctx.generate({ name: 'add_value' })).rejects.toThrow('strictly increasing timestamp')
	expect(await readFile(ctx.journalPath, 'utf8')).toBe(futureJournal)
	expect(await readdir(meta)).toEqual(snapshots)
	await writeFile(ctx.journalPath, ctx.originalJournal)

	const writers = await Promise.allSettled([
		ctx.generate({ name: 'add_value' }),
		ctx.generate({ name: 'concurrent_value' }),
	])
	expect(writers.some((writer) => writer.status === 'fulfilled')).toBe(true)
	const evolved = await ctx.history()
	expect(evolved).toHaveLength(2)
	expect(evolved[0]).toEqual(ctx.initial[0])
	await ctx.check({ against: 'release' })

	const sql = await readFile(ctx.migrationPath, 'utf8')
	await writeFile(ctx.migrationPath, sql + '\n')
	await expect(ctx.check({ against: 'release' })).rejects.toThrow(
		'published migration history was rewritten',
	)
	await writeFile(ctx.migrationPath, sql)

	const evolvedJournal = await readFile(ctx.journalPath, 'utf8')
	const renamed = resolve(ctx.fixtureRoot, 'drizzle/0000_renamed.sql')
	await rename(ctx.migrationPath, renamed)
	await writeFile(ctx.journalPath, evolvedJournal.replace(ctx.initial[0]!.tag, '0000_renamed'))
	await expect(ctx.check({ against: 'release' })).rejects.toThrow(
		'published migration history was rewritten',
	)
	await rename(renamed, ctx.migrationPath)
	await writeFile(ctx.journalPath, evolvedJournal)

	// A caller can use a migration directory with project files and notes in meta.
	await writeFile(resolve(ctx.fixtureRoot, 'drizzle/meta/_notes.md'), 'Keep this with the sources')
	const conflict = resolve(ctx.fixtureRoot, 'drizzle/0000_baseline.sql')
	await mkdir(conflict)
	await expect(ctx.rebase({ lineage: 'release-2', name: 'baseline' })).rejects.toThrow('EEXIST')
	expect(await ctx.history()).toEqual(evolved)
	expect(await readFile(ctx.migrationPath, 'utf8')).toBe(sql)
	await rmdir(conflict)
}

async function verifyLegacyResetAndRootHistory(ctx: {
	fixtureRoot: string
	sourceFile: string
	schema: (extra?: string) => string
	check: (options?: Omit<Parameters<typeof checkDatabaseMigrations>[0], 'root'>) => Promise<unknown>
	rebase: (
		options: Omit<Parameters<typeof rebaseDatabaseMigrations>[0], 'root'>,
	) => Promise<unknown>
}) {
	await expect(
		readFile(resolve(ctx.fixtureRoot, 'drizzle/meta/0001_snapshot.json')),
	).rejects.toMatchObject({ code: 'ENOENT' })
	// Older published reset baselines have a lineage and SQL, but no native journal.
	await mkdir(resolve(ctx.fixtureRoot, 'previous-reset'))
	await writeFile(
		resolve(ctx.fixtureRoot, 'previous-reset/pluxel-migrations.json'),
		JSON.stringify({
			version: 2,
			evolution: 'reset-on-schema-change',
			lineage: 'reset-previous',
			migrations: [],
		}),
	)
	await ctx.check({ against: 'previous-reset' })

	// An explicitly selected package root may itself contain the Drizzle history.
	for (const file of ['0000_baseline.sql', 'meta', 'pluxel-migrations.json']) {
		await rename(resolve(ctx.fixtureRoot, 'drizzle', file), resolve(ctx.fixtureRoot, file))
	}
	await ctx.rebase({ out: '.', lineage: 'root-history', name: 'root' })
	expect(await readFile(ctx.sourceFile, 'utf8')).toBe(ctx.schema(", value: text('value')"))
	await ctx.check({ out: '.' })
}
