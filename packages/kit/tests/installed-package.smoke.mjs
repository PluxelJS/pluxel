// Smoke-test real build outputs and declarations without access to src/.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const exports = pkg.publishConfig?.exports
assert(exports, 'Build first to generate publishConfig.exports')
assert(!JSON.stringify(exports).includes('./src/'), 'Published exports must not require source')
assert(!JSON.stringify(exports).includes('@pluxel/source'), 'Published exports must omit source')
assert.equal(exports['.'], undefined, 'Import Kit through its individual subpaths')
assert.equal(pkg.sideEffects, false)
assert.deepEqual(pkg.dependencies ?? {}, {})
assert.deepEqual(pkg.peerDependencies ?? {}, {})
const directory = mkdtempSync(join(tmpdir(), 'pluxel-consumer-'))
try {
	const installed = join(directory, 'node_modules', ...pkg.name.split('/'))
	cpSync(join(root, 'dist'), join(installed, 'dist'), { recursive: true })
	writeFileSync(
		join(installed, 'package.json'),
		JSON.stringify({
			name: pkg.name,
			version: pkg.version,
			type: 'module',
			exports,
		}),
	)
	writeFileSync(
		join(directory, 'consumer.mts'),
		`
import {
  ByteLimitError,
  readBoundedBytes,
  readBoundedText,
  type BodySource,
  type ReadBoundedOptions,
  type ResponseBody,
} from '@pluxel/kit/bytes';
import { createCache, type LocalCache } from '@pluxel/kit/cache';
import { SharedRequest, createResourcePool } from '@pluxel/kit/resource';
import { graph } from '@pluxel/kit/graph';
import { mapConcurrent, SKIP, toArray, reduce } from '@pluxel/kit/iter';
import { limit, keyedLimit } from '@pluxel/kit/limit';
import { retry } from '@pluxel/kit/retry';
import { singleflight } from '@pluxel/kit/singleflight';
import { sleep, until, waitFor } from '@pluxel/kit/wait';
const responseBody: ResponseBody = new Response('OK');
const bodySource: BodySource = responseBody;
const readOptions: ReadBoundedOptions = { expectedBytes: 2 };
const bytes: Uint8Array = await readBoundedBytes(responseBody, 2, readOptions);
if (!bodySource || bytes.length !== 2 || bytes[0] !== 79) throw new Error('Unexpected response bytes');
const text: string = await readBoundedText(new Response('HI'), 2, {});
if (text !== 'HI') throw new Error('Unexpected response text');
const limitError = new ByteLimitError(2, 3);
const limitErrorCode: 'byte_limit_exceeded' = limitError.code;
if (limitErrorCode !== 'byte_limit_exceeded') throw new Error('Unexpected error code');
const cache: LocalCache<string, number> = createCache({ maxEntries: 2 });
cache.set('sample', 5);
if (cache.get('sample') !== 5) throw new Error('Unexpected cache value');
const request = new SharedRequest(async signal => 1);
const pool = createResourcePool<string, number>();
const requestValue: number = await request.join();
const poolValue: number = await pool.load('key', async signal => 1);
if (requestValue !== 1 || poolValue !== 1) {
  throw new Error('Unexpected shared resource result');
}
request[Symbol.dispose]();
pool[Symbol.dispose]();
const g = graph<number>();
const run = g.compile(g.task({ input: g.input }, ({ input }) => input + 1));
const value: number = await run(2);
const values: number[] = await toArray(mapConcurrent([1, 2, 3], n => n === 2 ? SKIP : n * 2, { concurrency: 2 }));
if (value !== 3 || values.join(',') !== '2,6') throw new Error('Unexpected package result');
const total: number = await reduce(values, (sum, item) => sum + item, 0);
const limiter = limit({ concurrency: 2 });
const keyed = keyedLimit<string>({ concurrency: 1 });
const shared = singleflight<string, number>();
try {
  const first = shared.run('abc', () => limiter.run(() => 3));
  const observed: Promise<number> | undefined = shared.get('abc');
  if (observed !== first || shared.size !== 1) throw new Error('Unexpected shared observation');
  const lengths: number[] = await Promise.all([first, shared.run('abc', () => 99)]);
  await shared.drain();
  if (shared.get('abc') !== undefined) throw new Error('Settled shared work was retained');
  const result: number = await retry(() => keyed.run('key', () => lengths[0]!), {
    attempts: 2, shouldRetry: () => false,
  });
  await sleep(0);
  await until(() => true, { intervalMs: 0 });
  if (await waitFor(Promise.resolve(result)) !== 3 || total !== 8) throw new Error('Unexpected primitive result');
} finally {
  await shared[Symbol.asyncDispose]();
  await Promise.all([limiter[Symbol.asyncDispose](), keyed[Symbol.asyncDispose]()]);
}

`,
	)
	const options = { cwd: directory, stdio: 'inherit', env: { ...process.env, NODE_OPTIONS: '' } }
	// Compile only the consumer; the library must come from tsdown's existing dist/.
	const typescriptManifestUrl = import.meta.resolve('typescript/package.json')
	const typescriptManifest = JSON.parse(readFileSync(fileURLToPath(typescriptManifestUrl), 'utf8'))
	const tsc = fileURLToPath(new URL(typescriptManifest.bin.tsc, typescriptManifestUrl))
	execFileSync(
		process.execPath,
		[
			tsc,
			'--strict',
			'--target',
			'ES2022',
			'--module',
			'NodeNext',
			'--moduleResolution',
			'NodeNext',
			'--outDir',
			'build',
			'consumer.mts',
		],
		options,
	)
	execFileSync(process.execPath, ['--unhandled-rejections=strict', 'build/consumer.mjs'], options)
	// Consumers copy TypeScript examples out of node_modules before native Node execution.
	cpSync(join(root, 'examples'), join(directory, 'examples'), { recursive: true })
	writeFileSync(join(directory, 'package.json'), JSON.stringify({ type: 'module' }))
	execFileSync(process.execPath, ['--unhandled-rejections=strict', 'examples/run.ts'], options)
	console.log('Source-free package imports, declarations and standalone examples passed')
} finally {
	rmSync(directory, { recursive: true, force: true })
}
