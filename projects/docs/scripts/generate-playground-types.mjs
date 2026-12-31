import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite-plus/pack'

const docsRoot = fileURLToPath(new URL('..', import.meta.url))
const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url))
const valibotDeclarationPath = join(docsRoot, 'node_modules/valibot/dist/index.d.mts')
const valibotFormRoot = join(repositoryRoot, 'packages/valibot-form')
const valibotFormEntryPath = join(valibotFormRoot, 'src/index.ts')
const valibotFormTsconfigPath = join(valibotFormRoot, 'tsconfig.build.json')
const declarationDirectory = join(docsRoot, '.cache/playground-types')
const valibotFormOutputPath = join(declarationDirectory, 'valibot-form.d.ts')
const valibotFormMtsOutputPath = join(declarationDirectory, 'valibot-form.d.mts')

const valibot = await readFile(valibotDeclarationPath, 'utf8')

await mkdir(declarationDirectory, { recursive: true })
await rm(valibotFormOutputPath, { force: true })
await rm(valibotFormMtsOutputPath, { force: true })

await build({
	config: false,
	cwd: valibotFormRoot,
	entry: { 'valibot-form': valibotFormEntryPath },
	outDir: declarationDirectory,
	format: ['esm'],
	fixedExtension: false,
	deps: { neverBundle: ['valibot'] },
	dts: {
		emitDtsOnly: true,
		tsconfig: valibotFormTsconfigPath,
	},
	clean: false,
	logLevel: 'silent',
})

if (!existsSync(valibotFormOutputPath) && existsSync(valibotFormMtsOutputPath)) {
	await rename(valibotFormMtsOutputPath, valibotFormOutputPath)
}

const valibotForm = await readFile(valibotFormOutputPath, 'utf8')
if (!valibotForm.trim()) throw new Error('valibot-form declaration generation produced no output')

await writeFile(join(declarationDirectory, 'valibot.d.ts'), valibot)
