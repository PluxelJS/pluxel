import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { generateDtsBundle } from 'dts-bundle-generator'

const docsRoot = fileURLToPath(new URL('..', import.meta.url))
const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url))
const valibotDeclarationPath = join(docsRoot, 'node_modules/valibot/dist/index.d.mts')
const valibotFormEntryPath = join(repositoryRoot, 'packages/valibot-form/src/index.ts')
const declarationDirectory = join(docsRoot, '.cache/playground-types')

const valibot = await readFile(valibotDeclarationPath, 'utf8')
const [valibotForm] = generateDtsBundle(
	[
		{
			filePath: valibotFormEntryPath,
			libraries: { importedLibraries: ['valibot'] },
			output: { noBanner: true, exportReferencedTypes: false },
		},
	],
	{ preferredConfigPath: join(docsRoot, 'tsconfig.json') },
)

if (!valibotForm) throw new Error('valibot-form declaration generation produced no output')

await mkdir(declarationDirectory, { recursive: true })
await Promise.all([
	writeFile(join(declarationDirectory, 'valibot.d.ts'), valibot),
	writeFile(join(declarationDirectory, 'valibot-form.d.ts'), valibotForm),
])
