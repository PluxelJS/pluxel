import { test } from 'vitest'
import assert from 'node:assert/strict'
import { graph } from '@pluxel/async/graph'
import { SKIP } from '@pluxel/async/iter'
import { graph as sourceGraph } from '../src/graph/index.ts'
import { SKIP as sourceSkip } from '../src/iter/index.ts'

test('@pluxel/source exports resolve to source, not a stale build', () => {
	assert.equal(graph, sourceGraph)
	assert.equal(SKIP, sourceSkip)
})
