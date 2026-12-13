import { createAssetLoader } from './bounded-reads.ts'
import { createProcessor } from './process-records.ts'
import { processSharedRecords } from './shared-requests.ts'
import { cancelSubscriber } from './cancel-subscriber.ts'
import { cancelWaitExample } from './cancel-wait.ts'
import { sleep } from '@pluxel/kit/wait'

// Deterministic local adapters: no credentials, network, Plugin or Host required.
try {
	let reads = 0
	const assets = createAssetLoader(async (id) => {
		reads++
		return new Response(id)
	})
	try {
		await Promise.all([assets.load('icon'), assets.load('icon')])
		const value = await assets.load('icon')
		if (reads !== 1 || value?.length !== 4) throw new Error('Expected one shared read')
		console.log('bounded-reads:', { reads, bytes: value.length })
	} finally {
		assets.clear()
	}
	const batches: string[][] = []
	const processRecords = createProcessor({
		readRow: async (id, signal) => {
			signal.throwIfAborted()
			return { id, amount: Number(id) * 10 }
		},
		readMetadata: async (id, signal) => {
			signal.throwIfAborted()
			return { label: `row-${id}` }
		},
		writeBatch: async (records) => {
			batches.push(records.map(({ metadata }) => metadata.label))
		},
	})
	await processRecords(['1', '2', '3'], new AbortController().signal)
	console.log('process-records:', batches)

	const transient = new Error('temporary read failure')
	const attempts = new Map<string, number>()
	const saved: string[] = []
	await processSharedRecords(['a', 'a', 'b'], {
		signal: new AbortController().signal,
		read: async (id, signal) => {
			const attempt = (attempts.get(id) ?? 0) + 1
			attempts.set(id, attempt)
			await sleep(5, { signal })
			if (id === 'b' && attempt === 1) throw transient
			return id.toUpperCase()
		},
		shouldRetry: (error) => error === transient,
		save: async (record) => {
			saved.push(record)
		},
	})
	console.log('shared-requests:', { attempts: Object.fromEntries(attempts), saved })
	console.log('cancel-subscriber:', await cancelSubscriber())
	console.log('cancel-wait:', await cancelWaitExample())
} catch (error) {
	console.error('Example failed:', error)
	process.exitCode = 1
}
