import { mkdir, readFile, writeFile } from 'node:fs/promises'
import initCompiler, { TypstCompilerBuilder } from '@myriaddreamin/typst-ts-web-compiler'
import initRenderer, { TypstRenderer } from '@myriaddreamin/typst-ts-renderer'
import subsetFont from 'subset-font'
import {
	classicPreamble,
	exampleCharacters,
	initialSource,
} from '../src/examples/typst/document.ts'

await Promise.all([initCompiler(), initRenderer()])
const font = await subsetFont(
	await readFile(new URL('../src/assets/fonts/LXGWWenKai-Regular.ttf', import.meta.url)),
	exampleCharacters,
	{ noLayoutClosure: true, preserveNameIds: [0, 13, 14] },
)
const builder = new TypstCompilerBuilder()
builder.set_dummy_access_model()
await builder.set_package_registry({}, () => undefined)
await builder.add_raw_font(font)
using compiler = await builder.build()
compiler.add_source('/main.typ', `${classicPreamble}\n${initialSource}`)
using world = compiler.snapshot('/', '/main.typ', [])
const { result, diagnostics } = world.get_artifact(0, 3)
if (!result) throw new Error(`Typst example preview failed: ${JSON.stringify(diagnostics)}`)
using renderer = new TypstRenderer()
using session = renderer.session_from_artifact(result, 'vector')
const output = new URL('../.cache/typst-example/initial.svg', import.meta.url)
await mkdir(new URL('.', output), { recursive: true })
await writeFile(new URL('example.ttf', output), font)
await writeFile(output, renderer.svg_data(session, 0b0111))
