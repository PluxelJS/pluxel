import { availableParallelism } from 'node:os'
import { defineConfig } from 'vitest/config'
import { WxtVitest } from 'wxt/testing/vitest-plugin'

function resolveVitestMaxWorkers(): number {
	const explicit = Number.parseInt(process.env.PLUXEL_TEST_MAX_WORKERS ?? '', 10)
	if (Number.isInteger(explicit) && explicit > 0) return explicit
	const cores = availableParallelism()
	if (process.env.CI) return Math.max(1, Math.min(2, cores))
	return Math.max(1, Math.min(3, Math.ceil(cores / 4)))
}

export default defineConfig({
	plugins: [WxtVitest()],
	test: {
		include: ['tests/**/*.test.ts'],
		maxWorkers: resolveVitestMaxWorkers(),
	},
})
