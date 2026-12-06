import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { renderBenchmarkReport } from '../../../scripts/benchmark-report.mjs'
import { renderHostConfigReport } from '../../../scripts/host-config-bench-compare.mjs'

function scenario(name, samples) {
	return {
		name,
		nodes: 1,
		entriesPerNode: 2,
		rounds: samples.map(([base, head]) => ({
			base: { prepareMs: 10, readyMs: 20, readMs: 3, saveMs: base },
			head: { prepareMs: 10, readyMs: 20, readMs: 3, saveMs: head },
		})),
	}
}

it('leads with the largest absolute median increase and counts paired directions', () => {
	const { summary, details } = renderHostConfigReport([
		scenario('Small', [
			[1, 2],
			[1, 2],
		]),
		scenario('Many', [
			[100, 101],
			[10, 49],
			[11, 9],
		]),
		scenario('Large', [
			[200, 100],
			[210, 100],
			[212, 110],
		]),
	])
	expect(summary).toBe(
		'Many / Save and apply one field **+38.00 ms** (remeasure)<br>Large / Save and apply one field **-110.00 ms**',
	)
	expect(details).toContain(
		'| Many (1 × 2) | Save and apply one field | 11.00 | 49.00 | +38.00 | +345.5% | 2/3 | 1/3 |',
	)
	expect(details).toContain(
		'| Large (1 × 2) | Save and apply one field | 210.00 | 100.00 | -110.00 | -52.4% | 0/3 | 3/3 |',
	)
})

it('reports a decrease and an unchanged comparison without a slowdown alert', () => {
	expect(
		renderHostConfigReport([
			scenario('Large', [
				[100, 50],
				[110, 45],
			]),
		]).summary,
	).toBe('Large / Save and apply one field **-57.50 ms**')
	expect(renderHostConfigReport([scenario('Small', [[10, 10]])]).summary).toBe(
		'All measured medians are unchanged.',
	)
	const tiny = renderHostConfigReport([scenario('Small', [[10, 9.9999]])])
	expect(tiny.summary).toContain('**<0.01 ms faster**')
	expect(tiny.details).toContain('| 10.00 | 10.00 | 0.00 | 0.0% | 0/1 | 1/1 |')
})

it('includes reads of wide config records in the paired comparisons', () => {
	const wide = scenario('Wide record', [[10, 10]])
	wide.entriesPerNode = 1000
	wide.rounds[0].base.readMs = 120
	wide.rounds[0].head.readMs = 6
	const { summary, details } = renderHostConfigReport([wide])
	expect(summary).toContain('Wide record / Read config and sources')
	expect(details).toContain('| Wide record (1 × 1000) | Read config and sources | 120.00 | 6.00')
})

it('rejects missing or nonfinite samples', () => {
	expect(() => renderHostConfigReport([scenario('Large', [[100, Number.NaN]])])).toThrow(
		'Large / Save and apply',
	)
})

it('keeps partial benchmark results and the failed step visible above the folded timings', ({
	onTestFinished,
}) => {
	const resultDir = mkdtempSync(join(tmpdir(), 'pluxel-bench-summary-'))
	onTestFinished(() => rmSync(resultDir, { recursive: true, force: true }))
	const options = {
		resultDir,
		outcome: 'failure',
		runUrl: 'https://example.com/run/1',
		headSha: '1234567890',
	}
	const empty = renderBenchmarkReport(options)
	expect(empty).toContain('**Benchmark step failed.**')
	expect(empty.match(/Comparison unavailable/g)).toHaveLength(2)
	expect(empty).not.toContain('<details>')

	writeFileSync(join(resultDir, 'host-config.json'), JSON.stringify([scenario('Small', [[10, 7]])]))
	const partial = renderBenchmarkReport(options)
	const [visible, timings] = partial.split('<details>')
	expect(visible).toContain('| Core lifecycle | Comparison unavailable |')
	expect(visible).toContain(
		'| Host config (advisory) | Small / Save and apply one field **-3.00 ms** |',
	)
	expect(timings).toContain('<summary>Host config timings (4 comparisons)</summary>')
	expect(timings).toMatch(/<\/details>\n\n\[Run logs and artifacts\]/)

	mkdirSync(join(resultDir, 'head'))
	writeFileSync(join(resultDir, 'head/plugin-lifecycle.json'), '{')
	const error = vi.spyOn(console, 'error').mockImplementation(() => {})
	onTestFinished(() => error.mockRestore())
	const unreadable = renderBenchmarkReport(options)
	expect(unreadable).toContain('| Core lifecycle | **Unreadable report** |')
	expect(unreadable).toContain('**-3.00 ms**')
	expect(error).toHaveBeenCalledOnce()
})
