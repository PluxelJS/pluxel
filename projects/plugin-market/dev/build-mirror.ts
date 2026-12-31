import { resolve } from 'node:path'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { rolldown } from 'rolldown'
import { projectRoot } from './session.ts'

const virtualEntryId = '\0mirror-entry'
const migrations = readMigrationFiles({ migrationsFolder: resolve(projectRoot, 'migrations') }).map(
	({ sql }) => sql.join('\n'),
)

const bundle = await rolldown({
	input: virtualEntryId,
	cwd: projectRoot,
	platform: 'node',
	transform: { target: 'node26' },
	plugins: [
		{
			name: 'mirror-entry',
			resolveId(source, importer) {
				if (source === virtualEntryId) return virtualEntryId
				if (importer === virtualEntryId) {
					return this.resolve(source, resolve(projectRoot, 'package.json'), { skipSelf: true })
				}
				return null
			},
			load(id) {
				if (id === virtualEntryId) {
					return `import { main } from './src/catalog/mirror'; await main(${JSON.stringify(migrations)})`
				}
				return null
			},
		},
	],
})

try {
	await bundle.write({
		file: process.argv[2] ?? resolve(projectRoot, 'dist/mirror.mjs'),
		format: 'esm',
		codeSplitting: false,
	})
} finally {
	await bundle.close()
}
