import { test } from 'vitest'
import assert from 'node:assert/strict'
import { readBoundedBytes } from '@pluxel/kit/bytes'
import { readBoundedBytes as sourceBytes } from '../src/bytes/index.ts'
import { createResourcePool } from '@pluxel/kit/resource'
import { createResourcePool as sourcePool } from '../src/resource/index.ts'
import { createCache } from '@pluxel/kit/cache'
import { createCache as sourceCache } from '../src/cache/index.ts'
import { graph } from '@pluxel/kit/graph'
import { SKIP } from '@pluxel/kit/iter'
import { graph as sourceGraph } from '../src/graph/index.ts'
import { SKIP as sourceSkip } from '../src/iter/index.ts'

test('@pluxel/source exports resolve to source, not a stale build', () => {
	assert.equal(readBoundedBytes, sourceBytes)
	assert.equal(createResourcePool, sourcePool)
	assert.equal(createCache, sourceCache)
	assert.equal(graph, sourceGraph)
	assert.equal(SKIP, sourceSkip)
})
