import { execFileSync } from 'node:child_process'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { hostPackage } from '../support/workspace'
import { hostSharedPackages } from '../../src/shared-packages'

it('reserves the global transport identity for the Workbench capability', () => {
	expect(() => hostSharedPackages({ root: tmpdir(), packages: ['capnweb'] })).toThrow(
		'capability-scoped exact-version admission',
	)
})

it('shares the Store reactor through the Core subpath in native application and dependency modules', async () => {
	await using fixture = await createDiskFixture()
	const root = fixture.path
	const scope = join(root, 'node_modules/@pluxel')
	await mkdir(scope, { recursive: true })
	await symlink(fileURLToPath(new URL('../core', hostPackage)), join(scope, 'core'), 'dir')
	await writeFile(
		join(root, 'package.json'),
		'{"name":"application","private":true,"type":"module","dependencies":{"@pluxel/core":"*"}}',
	)
	await writeFile(
		join(root, 'project.mjs'),
		`
import { createStore } from '@pluxel/core/store'
export { createStore }
export function readCount(store) {
 return createStore(() => store.get().count)
}
`,
	)
	await writeFile(
		join(root, 'entry.mjs'),
		`
import { Store, batch, createStore } from '@pluxel/core/store'
import { createStore as nativeFactory, readCount } from './project.mjs'
export default function () {
 const store = new Store({ count: 0 })
 const projection = readCount(store)
 const observed = []
 const sub = projection.subscribe(count => observed.push(count))
 try {
  batch(() => {
   store.setState(() => ({ count: 1 }))
   store.setState(() => ({ count: 2 }))
  })
  return { shared: createStore === nativeFactory, observed, current: projection.get() }
 } finally { sub.unsubscribe() }
}
`,
	)
	const loader = new URL('src/native-source-loader.ts', hostPackage)
	const tsx = new URL('../rolldown/node_modules/tsx/dist/loader.mjs', hostPackage)
	const output = execFileSync(
		process.execPath,
		[
			'--import',
			tsx.href,
			'--input-type=module',
			'-e',
			`
import assert from 'node:assert/strict'
import { createNativeSourceLoader } from ${JSON.stringify(loader.href)}
const source = await createNativeSourceLoader({ root: process.cwd() })
try {
 const app = await source.loadApplication(process.cwd() + '/entry.mjs')
 assert.deepEqual(app(), { shared: true, observed: [2], current: 2 })
 console.log('SHARED_STORE_OK')
} finally { source.close() }
`,
		],
		{ cwd: root, encoding: 'utf8' },
	)
	expect(output).toContain('SHARED_STORE_OK')
}, 30_000)
