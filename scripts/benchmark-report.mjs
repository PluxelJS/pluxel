import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tolerancePct } from '../packages/core/bench/pluginLifecycle/env.ts'
import { renderLifecycleReport } from '../packages/core/bench/pluginLifecycle/report.ts'
import { renderHostConfigReport } from './host-config-bench-compare.mjs'

function readSection(path, render) {
	try {
		return render(JSON.parse(readFileSync(path, 'utf8')))
	} catch (error) {
		if (error.code === 'ENOENT') return { summary: 'Comparison unavailable' }
		console.error(`Could not render ${path}: ${error.message}`)
		return { summary: '**Unreadable report**' }
	}
}

export function renderBenchmarkReport({ resultDir, outcome, runUrl, headSha }) {
	const core = readSection(join(resultDir, 'head/plugin-lifecycle.json'), (report) =>
		renderLifecycleReport(report, tolerancePct),
	)
	const host = readSection(join(resultDir, 'host-config.json'), renderHostConfigReport)
	return (
		[
			'## Benchmarks',
			outcome === 'failure' && '**Benchmark step failed.**',
			outcome === 'cancelled' && '**Benchmark step was cancelled.**',
			[
				'| Benchmark | Result |',
				'| --- | --- |',
				`| Core lifecycle | ${core.summary} |`,
				`| Host config (advisory) | ${host.summary} |`,
			].join('\n'),
			core.details,
			host.details,
			`[Run logs and artifacts](${runUrl}) · \`${headSha.slice(0, 7)}\``,
		]
			.filter(Boolean)
			.join('\n\n') + '\n'
	)
}

if (import.meta.main) {
	const { BENCHMARK_OUTCOME, HEAD_REF, GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } =
		process.env
	process.stdout.write(
		renderBenchmarkReport({
			resultDir: '.bench-results/core',
			outcome: BENCHMARK_OUTCOME,
			headSha: HEAD_REF,
			runUrl: `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`,
		}),
	)
}
