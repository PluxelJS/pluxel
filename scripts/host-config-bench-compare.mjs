import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scenarios = [
	{ name: 'Small config', nodes: 1, entriesPerNode: 2 },
	{ name: 'Large value', nodes: 1, entriesPerNode: 1_000 },
	{ name: 'Many nodes', nodes: 250, entriesPerNode: 4 },
	{ name: 'Wide record', nodes: 1, entriesPerNode: 1_000, shape: 'record' },
]
const operations = [
	['Prepare Host', 'prepareMs'],
	['Ready', 'readyMs'],
	['Save and apply one field', 'saveMs'],
	['Read config and sources', 'readMs'],
]

function median(values) {
	const sorted = values.toSorted((a, b) => a - b)
	return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2
}

function signed(amount, precision) {
	const rounded = Number(amount.toFixed(precision))
	return (rounded > 0 ? '+' : '') + rounded.toFixed(precision)
}

export function renderHostConfigReport(results) {
	const rows = results.flatMap(({ name, nodes, entriesPerNode, rounds }) =>
		operations.map(([operation, key]) => {
			const times = (revision) => rounds.map((round) => round[revision][key])
			const base = times('base')
			const head = times('head')
			assert.ok(
				rounds.length > 0 && [...base, ...head].every((ms) => Number.isFinite(ms) && ms > 0),
				`Missing or invalid timing for ${name} / ${operation}`,
			)
			const baseMs = median(base)
			const headMs = median(head)
			const deltaMs = headMs - baseMs
			const slower = head.filter((ms, index) => ms > base[index]).length
			const faster = head.filter((ms, index) => ms < base[index]).length
			return {
				name,
				nodes,
				entriesPerNode,
				operation,
				deltaMs,
				baseMs,
				headMs,
				changePct: (deltaMs / baseMs) * 100,
				slower,
				faster,
				count: rounds.length,
			}
		}),
	)
	assert.ok(rows.length > 0, 'Host config comparison requires at least one scenario')
	const byIncrease = rows.toSorted((a, b) => b.deltaMs - a.deltaMs)
	const findings = []
	function describeChange(row) {
		const slower = row.deltaMs > 0
		const change =
			Number(row.deltaMs.toFixed(2)) === 0
				? `<0.01 ms ${slower ? 'slower' : 'faster'}`
				: `${signed(row.deltaMs, 2)} ms`
		const mixed = (slower ? row.slower : row.faster) < row.count
		return `${row.name} / ${row.operation} **${change}**${mixed ? ' (remeasure)' : ''}`
	}
	const increase = byIncrease[0]
	const decrease = byIncrease.at(-1)
	if (increase.deltaMs > 0) findings.push(describeChange(increase))
	if (decrease.deltaMs < 0) findings.push(describeChange(decrease))
	if (findings.length === 0) findings.push('All measured medians are unchanged.')

	const lines = [
		'<details>',
		`<summary>Host config timings (${rows.length} comparisons)</summary>`,
		'',
		'Highlights show the largest increase and decrease in median elapsed time. Slower and faster pairs count rounds where head took longer or less time than base. Mixed directions warrant remeasurement.',
		'',
		'| Scenario | Operation | Base median ms | Head median ms | Δ ms | Δ % | Slower pairs | Faster pairs |',
		'| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
		...rows.map(
			(row) =>
				`| ${row.name} (${row.nodes} × ${row.entriesPerNode}) | ${row.operation} | ${row.baseMs.toFixed(2)} | ${row.headMs.toFixed(2)} | ${signed(row.deltaMs, 2)} | ${signed(row.changePct, 1)}% | ${row.slower}/${row.count} | ${row.faster}/${row.count} |`,
		),
		'',
		'### Run conditions',
		'',
		'One running plugin on a local filesystem. Scenarios show persisted nodes × entries per node. Wide record uses individually named numeric fields. The other scenarios use arrays of 768-byte strings. Ready includes preparation. The config read follows the save.',
		'',
		'Each round opens fresh copies of the seed document in separate base and head processes, alternating the order. Imports, closing and reopening to verify every saved node are outside timing. The artifact includes input sizes and every sample.',
		'',
		'</details>',
	]
	return { summary: findings.join('<br>'), details: lines.join('\n') }
}

if (import.meta.main) {
	const [baseDir, headDir, resultDir] = process.argv.slice(2)
	const fixture = readFileSync(
		new URL('../packages/host/bench/config-persistence.mjs', import.meta.url),
	)
	const revisions = { base: baseDir, head: headDir }
	const results = []
	const work = mkdtempSync(join(tmpdir(), 'pluxel-config-bench-'))
	try {
		for (const scenario of scenarios) {
			const rounds = []
			const seedDirectory = (revision) => join(work, scenario.name, revision)
			function run(revision, mode, prefix) {
				return execFileSync(
					process.execPath,
					[
						'--input-type=module',
						'-',
						mode,
						prefix,
						String(scenario.nodes),
						String(scenario.entriesPerNode),
						scenario.shape ?? 'array',
					],
					{
						cwd: join(revisions[revision], 'packages/host'),
						input: fixture,
						encoding: 'utf8',
					},
				)
			}
			for (const revision of Object.keys(revisions)) {
				const seed = seedDirectory(revision)
				mkdirSync(seed, { recursive: true })
				run(revision, 'seed', seed)
			}
			const sample = join(work, 'sample')
			for (let round = 0; round < 6; round++) {
				const pair = {}
				for (const revision of round % 2 === 0 ? ['base', 'head'] : ['head', 'base']) {
					cpSync(seedDirectory(revision), sample, { recursive: true })
					pair[revision] = JSON.parse(run(revision, 'measure', sample))
					rmSync(sample, { recursive: true })
				}
				rounds.push(pair)
			}
			results.push({ ...scenario, rounds })
		}
	} finally {
		rmSync(work, { recursive: true, force: true })
	}
	const { summary, details } = renderHostConfigReport(results)
	const markdown = `# Host config (advisory)\n\n${summary}\n\n${details}\n`
	writeFileSync(join(resultDir, 'host-config.json'), JSON.stringify(results, null, 2))
	writeFileSync(join(resultDir, 'host-config.md'), markdown)
	console.log(markdown)
}
