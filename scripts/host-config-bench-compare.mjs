import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [baseDir, headDir, resultDir] = process.argv.slice(2)
const fixture = readFileSync(join(headDir, 'packages/host/bench/config-persistence.mjs'))
const samples = { base: [], head: [] }
const revisions = { base: baseDir, head: headDir }
for (let round = 0; round < 6; round++) {
	for (const label of round % 2 === 0 ? ['base', 'head'] : ['head', 'base']) {
		const output = execFileSync(process.execPath, ['--input-type=module'], {
			cwd: join(revisions[label], 'packages/host'),
			input: fixture,
			encoding: 'utf8',
		})
		samples[label].push(JSON.parse(output))
	}
}
writeFileSync(join(resultDir, 'host-config.json'), JSON.stringify(samples, null, 2))

function median(values) {
	const sorted = values.toSorted((a, b) => a - b)
	return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2
}

const lines = [
	'## Host config persistence',
	'',
	'One running plugin, 1,000 saved strings of 768 bytes, local filesystem. Six fresh processes per revision in alternating order. Times are medians in ms. Ready includes preparation. Seeding and module imports are outside timing.',
	'',
	'| Operation | Base ms | Head ms | Change |',
	'| --- | ---: | ---: | ---: |',
]
for (const [label, key] of [
	['Prepare Host', 'prepareMs'],
	['Ready', 'readyMs'],
	['Save and apply one field', 'saveMs'],
]) {
	const base = median(samples.base.map((sample) => sample[key]))
	const head = median(samples.head.map((sample) => sample[key]))
	const change = (head / base - 1) * 100
	lines.push(
		`| ${label} | ${base.toFixed(2)} | ${head.toFixed(2)} | ${change >= 0 ? '+' : ''}${change.toFixed(1)}% |`,
	)
}
lines.push('', 'Host timings are advisory. The artifact includes all samples.', '')
const markdown = lines.join('\n')
writeFileSync(join(resultDir, 'host-config.md'), markdown)
console.log(markdown)
