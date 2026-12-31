import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const outputPath = resolve(repoRoot, 'packages/workbench/src/workbench/icon-names.ts')
const rolldownPkgPath = resolve(repoRoot, 'packages/rolldown/package.json')

const requireFromRolldown = createRequire(rolldownPkgPath)
const iconsData = requireFromRolldown('@iconify-json/tabler/icons.json')
const infoData = requireFromRolldown('@iconify-json/tabler/info.json')

const canonicalOutlineNames = Object.entries(iconsData.icons)
	.filter(([name, icon]) => !name.endsWith('-filled') && !icon.hidden)
	.map(([name]) => name)
	.toSorted()

const header = [
	`// Generated from @iconify-json/tabler (Tabler Icons ${infoData.version ?? 'unknown'}, ${canonicalOutlineNames.length} canonical outline icons).`,
	'// Do not edit manually; run `node scripts/sync-workbench-icons.mjs` after upgrading @iconify-json/tabler.',
	'',
	'export type WorkbenchIcon =',
].join('\n')

const body = canonicalOutlineNames.map((name) => `\t| '${name}'`).join('\n')
const content = `${header}\n${body}\n`

if (process.argv.includes('--check')) {
	const existing = await readFile(outputPath, 'utf8').catch(() => '')
	if (existing !== content) {
		console.error(
			`[sync-workbench-icons] ${outputPath} is out of date with @iconify-json/tabler. Run \`node scripts/sync-workbench-icons.mjs\`.`,
		)
		process.exitCode = 1
	} else {
		console.info(
			`[sync-workbench-icons] OK (${canonicalOutlineNames.length} canonical outline icons, Tabler ${infoData.version ?? 'unknown'})`,
		)
	}
} else {
	await writeFile(outputPath, content, 'utf8')
	console.info(
		`[sync-workbench-icons] Wrote ${canonicalOutlineNames.length} canonical outline icons (Tabler ${infoData.version ?? 'unknown'}) to packages/workbench/src/workbench/icon-names.ts`,
	)
}
