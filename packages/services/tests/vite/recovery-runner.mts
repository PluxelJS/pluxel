import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { requirePluginService } from '@pluxel/core/internal'
import type { PluginHost } from '@pluxel/host'
import { readHostPluginStatusOverview, readHostRecentUpdates } from '@pluxel/host/internal'
import { hostVite } from '@pluxel/host-vite'
import { createLogger, createServer, type ViteDevServer } from 'vite'

const fixtureRoot = process.env.PLUXEL_WORKBENCH_HMR_ROOT!
const root = resolve(fixtureRoot, 'app')
const outsideRoot = resolve(fixtureRoot, 'external')
await mkdir(resolve(root, 'src'), { recursive: true })
await mkdir(outsideRoot, { recursive: true })

const ownerInitialSource = `import { BasePlugin, Plugin } from '@pluxel/core'

export const version = 'initial'

@Plugin()
export class Owner extends BasePlugin {
	readonly version = version
}

export { Dependent } from './dependent'
`

const dependentSource = `import { BasePlugin, Plugin } from '@pluxel/core'
import { Owner } from './index'

@Plugin()
export class Dependent extends BasePlugin {
	constructor(private readonly owner: Owner) {
		super()
	}
	version() {
		return this.owner.version
	}
}
`

const applicationSource = `import { plugin, defineHostApplication } from '@pluxel/host'
import { Owner, Dependent } from './src/index'

export default defineHostApplication((startup) => ({
	name: 'watcher-recovery',
	plugins: [plugin(Owner, { autoStart: true }), plugin(Dependent, { autoStart: true })],
	services: [],
	prepare({ host }) {
		startup.bindings.capture(host)
	},
}))
`

process.chdir(root)
await Promise.all([
	writeFile(
		resolve(root, 'package.json'),
		JSON.stringify({
			name: '@fixture/watcher-recovery',
			type: 'module',
			exports: { '.': './src/index.ts' },
		}),
	),
	writeFile(resolve(root, 'pluxel.static.ts'), applicationSource),
	writeFile(resolve(root, 'src/index.ts'), ownerInitialSource),
	writeFile(resolve(root, 'src/dependent.ts'), dependentSource),
])

let host: PluginHost | undefined
const errors: string[] = []
const logger = createLogger('silent')
logger.error = (message, options) => {
	errors.push(options?.error ? `${message}: ${String(options.error)}` : message)
}
const server: ViteDevServer = await createServer({
	configFile: false,
	root,
	cacheDir: resolve(root, '.vite-cache'),
	customLogger: logger,
	optimizeDeps: { noDiscovery: true, include: [] },
	plugins: hostVite({
		entry: resolve(root, 'pluxel.static.ts'),
		bindings: {
			capture(value: unknown) {
				host = value as PluginHost
			},
		},
	}),
	server: { host: '127.0.0.1', port: 0 },
})
const currentHost = () => {
	assert.ok(host, errors.join('\n'))
	return host
}
const waitForWatcherEvent = (event: 'add' | 'change', targetFile: string) =>
	new Promise<void>((resolveEvent, rejectEvent) => {
		const timer = setTimeout(() => {
			server.watcher.off(event, listener)
			rejectEvent(new Error(`Timed out waiting for watcher ${event}: ${targetFile}`))
		}, 10_000)
		const listener = (file: string) => {
			if (resolve(file) !== resolve(targetFile)) return
			clearTimeout(timer)
			server.watcher.off(event, listener)
			resolveEvent()
		}
		server.watcher.on(event, listener)
	})

async function eventually(check: () => void | Promise<void>): Promise<void> {
	const deadline = Date.now() + 25_000
	while (true) {
		try {
			await check()
			return
		} catch (error) {
			if (Date.now() >= deadline)
				throw new Error(
					`${String(error)}\nLatest update: ${JSON.stringify(host && readHostRecentUpdates(host.ctx)?.latestUpdate())}\nVite errors:\n${errors.join('\n')}`,
					{ cause: error },
				)
		}
		await delay(20)
	}
}

try {
	await server.listen()
	const { statuses } = await currentHost().status()
	const owner = statuses.find((item) => item.address.definition.exportName === 'Owner')!.address
	const dependent = statuses.find(
		(item) => item.address.definition.exportName === 'Dependent',
	)!.address
	const service = () => requirePluginService(currentHost().ctx)
	const assertRunningVersion = async (version: string) => {
		assert.equal(service().isRunning(owner), true, JSON.stringify(currentHost().catalog()))
		assert.equal(service().isRunning(dependent), true, JSON.stringify(currentHost().catalog()))
		const ownerInstance = service().getInstance(owner)!
		const dependentInstance = service().getInstance(dependent)!
		assert.equal(Reflect.get(ownerInstance, 'version'), version)
		assert.equal(Reflect.get(dependentInstance, 'version').call(dependentInstance), version)
	}

	await eventually(() => assertRunningVersion('initial'))
	const ownerPath = resolve(root, 'src/index.ts')
	const ownerSource = await readFile(ownerPath, 'utf8')
	const withHelper = (specifier: string) =>
		`import { helperVersion } from '${specifier}'\n` +
		ownerSource.replace('readonly version = version', 'readonly version = helperVersion')
	const expectRejected = async (change: () => Promise<unknown>, marker: string) => {
		const previous = readHostRecentUpdates(currentHost().ctx)?.latestUpdate()?.sequence
		await change()
		await eventually(() => {
			const latest = readHostRecentUpdates(currentHost().ctx)?.latestUpdate()
			assert.equal(latest?.state, 'settled')
			assert.equal(latest?.outcome, 'retained-previous')
			assert.notEqual(latest?.sequence, previous, marker)
		})
	}
	// The new module is absent from the committed closure. Fixing only it must retry the application.
	const newHelperPath = resolve(root, 'src/new-helper.ts')
	const newHelperAdded = waitForWatcherEvent('add', newHelperPath)
	await writeFile(
		newHelperPath,
		"throw new Error('NEW_HELPER_BROKEN'); export const helperVersion = 'broken'\n",
	)
	await newHelperAdded
	await expectRejected(() => writeFile(ownerPath, withHelper('./new-helper')), 'NEW_HELPER_BROKEN')
	await assertRunningVersion('initial')
	const evaluationError = readHostRecentUpdates(currentHost().ctx)?.latestUpdate()?.error
	assert.match(evaluationError?.message ?? '', /NEW_HELPER_BROKEN/)
	assert.match(evaluationError?.file ?? '', /new-helper\.ts$/)
	assert.ok(evaluationError?.importChain.some((file) => file.endsWith('src/index.ts')))
	assert.ok(evaluationError?.importChain.some((file) => file.endsWith('new-helper.ts')))
	await writeFile(newHelperPath, "export const helperVersion = 'helper-fixed'\n")
	await eventually(() => assertRunningVersion('helper-fixed'))

	// An unresolved import has no graph node. Creation must recover through its observed importer.
	await expectRejected(() => writeFile(ownerPath, withHelper('./missing-helper')), 'missing-helper')
	await assertRunningVersion('helper-fixed')
	const missingError = readHostRecentUpdates(currentHost().ctx)?.latestUpdate()?.error
	assert.ok(missingError?.importChain.some((file) => file.endsWith('src/index.ts')))
	assert.match(JSON.stringify(missingError), /missing-helper/)
	await writeFile(
		resolve(root, 'src/missing-helper.ts'),
		"export const helperVersion = 'created-helper'\n",
	)
	await eventually(() => assertRunningVersion('created-helper'))

	// ESM TypeScript uses .js import spellings even when the source file is .ts.
	await expectRejected(() => writeFile(ownerPath, withHelper('./esm-helper.js')), 'esm-helper.js')
	await assertRunningVersion('created-helper')
	await writeFile(
		resolve(root, 'src/esm-helper.ts'),
		"export const helperVersion = 'esm-created'\n",
	)
	await eventually(() => assertRunningVersion('esm-created'))

	// Creating a package manifest can resolve a missing directory import outside Vite's root.
	await writeFile(
		resolve(outsideRoot, 'value.js'),
		"export const helperVersion = 'outside-manifest-fixed'\n",
	)
	await expectRejected(
		() => writeFile(ownerPath, withHelper(relative(dirname(ownerPath), outsideRoot))),
		'outside package',
	)
	await assertRunningVersion('esm-created')
	await writeFile(
		resolve(outsideRoot, 'package.json'),
		JSON.stringify({ type: 'module', exports: './value.js' }),
	)
	await eventually(() => assertRunningVersion('outside-manifest-fixed'))

	// node_modules is ignored by Vite's default watcher. Completing an installation must still retry.
	await expectRejected(
		() => writeFile(ownerPath, withHelper('hmr-recovery-package')),
		'hmr-recovery-package',
	)
	await assertRunningVersion('outside-manifest-fixed')
	const packageRoot = resolve(root, 'node_modules/hmr-recovery-package')
	await mkdir(packageRoot, { recursive: true })
	await writeFile(
		resolve(packageRoot, 'package.json'),
		JSON.stringify({ name: 'hmr-recovery-package', type: 'module', exports: './index.js' }),
	)
	await writeFile(
		resolve(packageRoot, 'index.js'),
		"export const helperVersion = 'installed-package'\n",
	)
	await eventually(() => assertRunningVersion('installed-package'))

	// Repairing package metadata must invalidate Vite's own package resolution cache as well.
	const brokenPackage = resolve(root, 'node_modules/hmr-manifest-package')
	await mkdir(brokenPackage, { recursive: true })
	await writeFile(
		resolve(brokenPackage, 'package.json'),
		JSON.stringify({ name: 'hmr-manifest-package', type: 'module', exports: './missing.js' }),
	)
	await writeFile(
		resolve(brokenPackage, 'index.js'),
		"export const helperVersion = 'manifest-fixed'\n",
	)
	await expectRejected(
		() => writeFile(ownerPath, withHelper('hmr-manifest-package')),
		'hmr-manifest-package',
	)
	await assertRunningVersion('installed-package')
	await writeFile(
		resolve(brokenPackage, 'package.json'),
		JSON.stringify({ name: 'hmr-manifest-package', type: 'module', exports: './index.js' }),
	)
	await eventually(() => assertRunningVersion('manifest-fixed'))

	// Once accepted, abandoned failed candidates cannot keep admitting unrelated updates.
	const previousSequence = readHostRecentUpdates(currentHost().ctx)?.latestUpdate()?.sequence
	await writeFile(ownerPath, ownerSource)
	let sequence: number | undefined
	await eventually(async () => {
		await assertRunningVersion('initial')
		// Running instances precede route settlement and retirement of the previous watches.
		const latest = readHostRecentUpdates(currentHost().ctx)?.latestUpdate()
		assert.equal(latest?.state, 'settled')
		assert.equal(latest?.outcome, 'applied')
		assert.notEqual(latest?.sequence, previousSequence)
		assert.equal(latest?.trigger, relative(root, ownerPath).replaceAll('\\', '/'))
		const settled = await readHostPluginStatusOverview(currentHost().ctx)
		assert.equal(settled.statuses[0]?.recentUpdate?.batch.sequence, latest?.sequence)
		sequence = latest?.sequence
	})
	assert.ok(sequence !== undefined)
	const abandonedChanged = waitForWatcherEvent('change', newHelperPath)
	await writeFile(newHelperPath, "throw new Error('ABANDONED_HELPER')\n")
	await abandonedChanged
	await delay(150)
	await assertRunningVersion('initial')
	const afterAbandonedUpdate = await readHostPluginStatusOverview(currentHost().ctx)
	assert.equal(afterAbandonedUpdate.statuses[0]?.recentUpdate?.batch.sequence, sequence)
	assert.equal(readHostRecentUpdates(currentHost().ctx)?.latestUpdate()?.sequence, sequence)
} finally {
	await server.close()
}
