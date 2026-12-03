import { expect, it } from 'vitest'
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
	const report = renderHostConfigReport([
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
	const [headline] = report.split('\n')
	expect(headline).toContain('Many / Save and apply one field')
	expect(headline).toContain('+38.00 ms (+345.5%)')
	expect(headline).toContain('2/3 paired rounds')
	expect(headline).toContain('remeasure')
	expect(headline).toContain(
		'Large / Save and apply one field, **-110.00 ms (-52.4%)** (3/3 paired rounds faster)',
	)
	expect(report).toContain(
		'| Small (1 × 2) | Save and apply one field | 1.00 | 2.00 | +1.00 | +100.0% | 2/2 |',
	)
})

it('reports a decrease and an unchanged comparison without a slowdown alert', () => {
	expect(
		renderHostConfigReport([
			scenario('Large', [
				[100, 50],
				[110, 45],
			]),
		]).split('\n')[0],
	).toContain(
		'Largest median decrease for Large / Save and apply one field, **-57.50 ms (-54.8%)**',
	)
	expect(renderHostConfigReport([scenario('Small', [[10, 10]])]).split('\n')[0]).toContain(
		'medians are unchanged',
	)
	expect(renderHostConfigReport([scenario('Small', [[10, 9.9999]])])).toContain(
		'| 10.00 | 10.00 | 0.00 | 0.0% | 0/1 |',
	)
})

it('includes reads of wide config records in the paired comparisons', () => {
	const wide = scenario('Wide record', [[10, 10]])
	wide.entriesPerNode = 1000
	wide.rounds[0].base.readMs = 120
	wide.rounds[0].head.readMs = 6
	const report = renderHostConfigReport([wide])
	expect(report.split('\n')[0]).toContain('Wide record / Read config and sources')
	expect(report).toContain('| Wide record (1 × 1000) | Read config and sources | 120.00 | 6.00')
})

it('rejects missing or nonfinite samples', () => {
	expect(() => renderHostConfigReport([scenario('Large', [[100, Number.NaN]])])).toThrow(
		'Large / Save and apply',
	)
})
