import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { formatPluginDefinitionReference } from '@pluxel/core'
import { controlHmr, runScript } from '@pluxel/agent-sdk'
import { hostVite } from '@pluxel/host-vite'
import { createServer } from 'vite'
import { openProjectControl } from './script-control.fixture.mjs'

const workspace = fileURLToPath(new URL('../../../', import.meta.url))
const require = createRequire(import.meta.url)
const requireRolldown = createRequire(require.resolve('@pluxel/rolldown/package.json'))
const root = await mkdtemp(join(tmpdir(), 'pluxel-hmr-control-'))
const target = { root }
const entries = ['probe', 'neighbor']
const pluginFile = (name) => join(root, 'entries', name + '.entry.ts')
const artifactFile = join(root, 'content.txt')
const appFile = join(root, 'app.ts')
const clockFile = join(root, 'clock.ts')
const offsetFile = join(root, 'entries/offset.mjs')
const messagesFile = join(root, 'messages/zh-CN.json')
const scriptFile = join(root, 'read.ts')
const entry = (name) => ({
	kind: 'source-entry',
	sourceSpace: 'app',
	path: 'entries/' + name + '.entry.ts',
})
const metrics = {
	evaluated: [],
	started: [],
	stopped: [],
	translations: [],
	deliveries: [],
	artifact: null,
	gate: null,
}
const errors = []
const updates = []
globalThis.__pluxelHmrTest = metrics
let server
let instance
let persistentControl

async function getControl() {
	if (!persistentControl) persistentControl = await openProjectControl(instance)
	return persistentControl
}

function closeControl() {
	if (!persistentControl) return
	const current = persistentControl
	persistentControl = undefined
	current[Symbol.dispose]()
}

async function withControl(fn) {
	try {
		return await fn(await getControl())
	} catch {
		closeControl()
		return await fn(await getControl())
	}
}

function plugin(name, version) {
	const generation = name + ':' + version
	return `
import { BasePlugin, Plugin } from '@pluxel/core'
import { offset } from './offset.mjs'
import { metrics } from '../metrics.ts'
${name === 'probe' ? "import { resolveLocale } from '#i18n'\nimport { m } from '#i18n/messages'" : ''}
metrics.evaluated.push('${generation}')
@Plugin()
export class Probe extends BasePlugin {
  readonly version: ${version} = ${version}
  readonly value = this.version + offset
  ${version === 0 ? 'preview' : 'render'}(): number { return this.value }
  async init() {
    metrics.started.push('${generation}')
    ${
			name === 'fixed'
				? `this.ctx.events.bus.on('hmr:tick', () => metrics.deliveries.push(${version}))
    metrics.tick = () => this.ctx.events.bus.emit('hmr:tick')`
				: ''
		}
    ${name === 'probe' ? "metrics.translations.push(m['groups.count']({ count: this.value }, { locale: resolveLocale('zh_cn') }))" : ''}
    ${name === 'probe' ? 'await metrics.gate?.promise' : ''}
    return () => { metrics.stopped.push('${generation}') }
  }
}
`
}

function application(name) {
	return `
import { defineApplication, defineHostService } from '@pluxel/host'
import { installRootService } from '@pluxel/core/host'
import { Clock } from './clock.ts'
export default defineApplication(() => ({
  name: '${name}',
  services: [defineHostService({
    name: 'clock', provides: [installRootService(Clock, { create: () => new Clock() })],
  })],
  sources: [{ directory: './entries', include: ['*.entry.ts'] }],
  externalPlugins: ${JSON.stringify(
		entries.map((label) => ({
			definition: { entry: entry(label), exportName: 'Probe' },
			autoStart: true,
		})),
	)},
}))
`
}

async function status() {
	return await withControl((client) => client.describe())
}

async function until(check, description) {
	const deadline = Date.now() + 20_000
	while (Date.now() < deadline) {
		const result = await check()
		if (result) return result
		await delay(15)
	}
	throw new Error(
		description + ': ' + JSON.stringify({ status: await status(), errors: errors.slice(-2) }),
	)
}

async function observed(change) {
	const { hmr } = await status()
	const before = hmr.observedRevision
	await change()
	return until(async () => {
		const current = await status()
		return current.hmr.observedRevision > before && current
	}, 'Expected the watcher to admit the file change')
}

async function control(action) {
	const { run } = await controlHmr({ target, action, timeoutMs: 60_000 })
	assert.equal(run.state, 'succeeded', JSON.stringify({ run, errors: errors.slice(-2) }))
	return run.value
}

async function readPlugin(expected) {
	const { run } = await runScript({ target, file: scriptFile })
	assert.equal(run.state, 'succeeded', JSON.stringify(run))
	assert.equal(run.value, expected)
	return run
}

async function materials() {
	return await withControl(async (client) => {
		const index = await client.materials()
		const selected = index.definitions.find(
			({ definition }) => definition.entry.path === entry('probe').path,
		)
		assert.ok(selected, JSON.stringify(index))
		async function readJson(path) {
			const buffers = []
			let offset = 0
			for (;;) {
				const chunk = await client.materialFile({ snapshot: selected.snapshot, path, offset })
				buffers.push(Buffer.from(chunk.data, 'base64'))
				if (chunk.done) break
				offset = chunk.nextOffset
			}
			return JSON.parse(Buffer.concat(buffers).toString('utf8'))
		}
		const [material, catalog] = await Promise.all([
			readJson('manifest.json'),
			readJson('catalog.json'),
		])
		const { members } = catalog.find(
			(row) =>
				row.kind === 'plugin' &&
				row.reference === formatPluginDefinitionReference(selected.definition),
		)
		const clock = index.services.find(({ definition }) => definition.exportName === 'Clock')
		assert.ok(clock, JSON.stringify(index.services))
		assert.equal(clock.snapshot, selected.snapshot)
		const clockMembers = catalog.find(
			(row) =>
				row.kind === 'service' &&
				row.reference === formatPluginDefinitionReference(clock.definition),
		).members
		const contract = (name) =>
			material.definitions.find(({ definition }) => definition.entry.path === entry(name).path)
				.contracts.instance
		return {
			snapshot: selected.snapshot,
			probe: contract('probe'),
			neighbor: contract('neighbor'),
			members,
			clockMembers,
		}
	})
}

try {
	await mkdir(join(root, 'node_modules/@pluxel'), { recursive: true })
	for (const name of ['host', 'core', 'agent-sdk']) {
		await symlink(
			join(workspace, 'packages', name),
			join(root, 'node_modules/@pluxel', name),
			'dir',
		)
	}
	for (const directory of ['entries', 'project.inlang', 'messages'])
		await mkdir(join(root, directory))
	const files = {
		'package.json': JSON.stringify({
			type: 'module',
			imports: {
				'#i18n': './.pluxel/i18n/index.js',
				'#i18n/messages': './.pluxel/i18n/messages.js',
			},
		}),
		'project.inlang/settings.json': JSON.stringify({
			baseLocale: 'en',
			locales: ['en', 'zh-CN'],
			modules: ['./message-format.mjs'],
			'plugin.inlang.messageFormat': { pathPattern: './messages/{locale}.json' },
		}),
		'message-format.mjs': await readFile(requireRolldown.resolve('@inlang/plugin-message-format')),
		'messages/en.json': JSON.stringify({ groups: { count: 'Groups: {count}' } }),
		'messages/zh-CN.json': JSON.stringify({ groups: { count: 'Original: {count}' } }),
		'tsconfig.json': JSON.stringify({
			compilerOptions: {
				target: 'ESNext',
				module: 'ESNext',
				moduleResolution: 'Bundler',
				// Keep declaration inputs under the fixture's node_modules so HMR
				// observes fixture code independently of concurrent framework builds.
				preserveSymlinks: true,
				strict: true,
				skipLibCheck: true,
				experimentalDecorators: true,
				allowImportingTsExtensions: true,
				allowJs: true,
				noEmit: true,
				types: ['node'],
				typeRoots: [dirname(dirname(require.resolve('@types/node/package.json')))],
				lib: ['ESNext', 'DOM'],
			},
			include: ['*.ts', 'entries/*'],
		}),
		'metrics.ts': `
export const metrics = (globalThis as unknown as { __pluxelHmrTest: {
  evaluated: string[], started: string[], stopped: string[],
  translations: string[],
  gate: PromiseWithResolvers<void> | null
} }).__pluxelHmrTest
`,
		'app.ts': application('original'),
		'clock.ts': 'export class Clock { now(): number { return 1 } }',
		'content.txt': 'initial',
		'entries/offset.mjs': 'export const offset = 0',
		'entries/probe.entry.ts': 'export const invalid = ;',
		'entries/neighbor.entry.ts': plugin('neighbor', 0),
		'read.ts': `
import type { Script } from '@pluxel/agent-sdk/host'
import { Probe } from './entries/probe.entry.ts'
export default (async (sdk) => {
  const { instance } = await sdk.plugin(Probe).instance()
  return instance.value
}) satisfies Script
`,
	}
	for (const [file, content] of Object.entries(files)) await writeFile(join(root, file), content)

	server = await createServer({
		root,
		configFile: false,
		server: { port: 0, host: '127.0.0.1' },
		plugins: [
			...hostVite({
				entry: 'app.ts',
				scripts: true,
				async onUpdateSettled(update) {
					updates.push(update)
					if (updates.length === 1) throw new Error('test update observer rejection')
				},
			}),
			{
				name: 'fixture:content',
				api: {
					pluxelHost: {
						attach({ server: vite }) {
							vite.watcher.add(artifactFile)
							return {
								tracks: (file) => file === artifactFile,
								async prepareCandidate() {
									const content = await readFile(artifactFile, 'utf8')
									return {
										commit() {
											metrics.artifact = content
										},
										rollback() {},
									}
								},
							}
						},
					},
				},
			},
		],
		customLogger: {
			hasWarned: false,
			info() {},
			warn() {},
			warnOnce() {},
			clearScreen() {},
			hasErrorLogged() {
				return false
			},
			error(message, details) {
				errors.push(details?.error?.stack ?? message)
			},
		},
	})
	await server.listen()
	const discovery = join(root, '.pluxel/dev-console')
	const [record] = await readdir(discovery)
	instance = JSON.parse(await readFile(join(discovery, record), 'utf8'))

	// HMR belongs to the Vite instance and can repair an unavailable Host.
	const initialStatus = await status()
	assert.equal(initialStatus.application.state, 'unavailable')
	assert.deepEqual(updates, [initialStatus.application.latestUpdate])
	assert.equal(updates[0].outcome, 'failed')
	assert.ok(errors.some((error) => error.includes('test update observer rejection')))
	assert.ok(
		metrics.evaluated.includes('neighbor:0'),
		'the valid sibling was evaluated before failure',
	)
	const paused = await control('pause')
	assert.equal(paused.hmr.mode, 'paused')
	await observed(() => writeFile(pluginFile('probe'), plugin('probe', 0)))
	assert.deepEqual(metrics.started, [])
	const recovered = await control('apply')
	assert.equal(recovered.application.state, 'ready')
	const original = await readPlugin(0)
	const accepted = await materials()
	assert.ok(accepted.members.includes('preview'))
	assert.deepEqual(accepted.clockMembers, ['now'])

	// Intermediate saves stay out of the running catalog and its control materials.
	await observed(() => writeFile(pluginFile('probe'), 'export const stillInvalid = ;'))
	const dirty = await runScript({ target, file: scriptFile })
	assert.equal(dirty.run.error?.code, 'hmr_pending', JSON.stringify(dirty.run))
	const failed = await controlHmr({ target, action: 'apply' })
	assert.equal(failed.run.state, 'failed')
	const rejectedStatus = await status()
	assert.equal(rejectedStatus.application.latestUpdate.outcome, 'retained-previous')
	assert.deepEqual(updates.at(-1), rejectedStatus.application.latestUpdate)
	const retained = await materials()
	assert.equal(retained.snapshot, accepted.snapshot)
	assert.deepEqual(retained.members, accepted.members)
	assert.deepEqual(retained.clockMembers, accepted.clockMembers)
	assert.deepEqual(metrics.stopped, [])

	await observed(() => writeFile(pluginFile('probe'), plugin('probe', 1)))
	const applied = await control('apply')
	assert.equal(applied.hmr.mode, 'paused')
	await readPlugin(1)
	const next = await materials()
	assert.notEqual(next.snapshot, accepted.snapshot)
	assert.notEqual(next.probe, accepted.probe)
	assert.equal(next.neighbor, accepted.neighbor)
	assert.ok(next.members.includes('render'))
	assert.ok(!next.members.includes('preview'))
	assert.deepEqual(metrics.stopped, ['probe:0'])

	// A real watcher event arriving during initialization waits for the next apply.
	const gate = Promise.withResolvers()
	metrics.gate = gate
	await observed(() => writeFile(pluginFile('probe'), plugin('probe', 2)))
	const applying = control('apply')
	try {
		await until(async () => {
			const current = await status()
			return current.hmr.running && metrics.started.includes('probe:2')
		}, 'Expected the next Plugin generation to enter while applying')
		await observed(() => writeFile(pluginFile('probe'), plugin('probe', 3)))
	} finally {
		metrics.gate = null
		gate.resolve()
		await applying
	}
	assert.equal(metrics.started.at(-1), 'probe:2')
	await control('apply')
	assert.equal(metrics.started.at(-1), 'probe:3')
	assert.equal(metrics.translations.at(-1), 'Original: 3')

	await observed(() => writeFile(artifactFile, 'updated content'))
	await control('apply')
	assert.equal(metrics.artifact, 'updated content')
	assert.equal(metrics.started.filter((item) => item === 'probe:3').length, 1)

	await observed(() => writeFile(appFile, application('replacement')))
	await control('apply')
	const replacement = await status()
	assert.equal(replacement.instanceId, instance.instanceId)
	assert.notEqual(replacement.hostEpoch, original.hostEpoch)
	assert.deepEqual(updates.at(-1), replacement.application.latestUpdate)
	assert.equal(metrics.started.filter((item) => item === 'probe:3').length, 2)
	assert.equal(metrics.translations.at(-1), 'Original: 3')

	await observed(() =>
		writeFile(clockFile, 'export class Clock { timestamp(): number { return 2 } }'),
	)
	const pendingClock = await materials()
	assert.deepEqual(pendingClock.clockMembers, ['now'])
	await control('apply')
	const updatedClock = await materials()
	assert.deepEqual(updatedClock.clockMembers, ['timestamp'])

	// Matching bytes cannot bypass validation of the physical source owner.
	const linkedSource = join(root, 'same-bytes.ts')
	await writeFile(linkedSource, plugin('probe', 3))
	await observed(() => writeFile(pluginFile('probe'), plugin('probe', 3)))
	await rm(pluginFile('probe'))
	await symlink(linkedSource, pluginFile('probe'))
	const invalidOwner = await controlHmr({ target, action: 'apply' })
	assert.equal(invalidOwner.run.state, 'failed')
	assert.match(invalidOwner.run.error?.message ?? '', /symbolic link/)
	await observed(async () => {
		await rm(pluginFile('probe'))
		await writeFile(pluginFile('probe'), plugin('probe', 3))
	})
	const resumed = await control('resume')
	assert.equal(resumed.hmr.mode, 'auto')
	assert.equal(resumed.hmr.pending.files, 0)
	assert.equal(metrics.started.at(-1), 'probe:3')

	// In auto mode a dependency edit reaches the Plugin and the next script import.
	await observed(() => writeFile(offsetFile, 'export const offset = 10'))
	await until(async () => {
		const current = await status()
		return current.hmr.mode === 'auto' && !current.hmr.running && current.hmr.pending.files === 0
	}, 'Expected the automatic dependency update to settle')
	await readPlugin(13)

	// Catalog edits obey pause/apply and replace only the importing Plugin.
	assert.equal(metrics.translations.at(-1), 'Original: 13')
	const beforeTranslation = await control('pause')
	const previousStarts = [...metrics.started]
	const { observedRevision } = beforeTranslation.hmr
	await observed(() =>
		writeFile(messagesFile, JSON.stringify({ groups: { count: 'Translated: {count}' } })),
	)
	const staged = await status()
	assert.equal(staged.hmr.pending.files, 1)
	assert.equal(staged.hmr.observedRevision, observedRevision + 1)
	assert.equal(metrics.translations.at(-1), 'Original: 13')
	const translations = await control('apply')
	assert.equal(translations.application.latestUpdate.trigger, 'messages/zh-CN.json')
	assert.deepEqual(metrics.started, [...previousStarts, 'probe:3'])
	assert.equal(metrics.translations.at(-1), 'Translated: 13')

	await observed(() => writeFile(messagesFile, '{"groups":'))
	const invalidCatalog = await controlHmr({ target, action: 'apply' })
	assert.equal(invalidCatalog.run.state, 'failed')
	const rejectedTranslation = await status()
	assert.equal(rejectedTranslation.application.latestUpdate.outcome, 'retained-previous')
	assert.equal(metrics.translations.at(-1), 'Translated: 13')
	await observed(() =>
		writeFile(messagesFile, JSON.stringify({ groups: { count: 'Repaired: {count}' } })),
	)
	const repairedTranslation = await control('resume')
	assert.equal(metrics.translations.at(-1), 'Repaired: 13')
	assert.deepEqual(metrics.started, [...previousStarts, 'probe:3', 'probe:3'])
	assert.equal(repairedTranslation.hmr.pending.files, 0)

	// Same declarations, different constructor. Keep the startup closure and unrelated
	// generations, including a source plugin under the very same watcher.
	await control('pause')
	const fixed = join(root, 'entries/fixed.ts')
	const setting = join(root, 'setting.ts')
	const fixedSource = (version) =>
		"import { name } from '../setting.ts'\n" + plugin('fixed', version) + '\nmetrics.shared = name'
	await writeFile(fixed, fixedSource(1))
	await writeFile(setting, "export const name = 'one'")
	const assembled = `
import { plugin, defineApplication } from '@pluxel/host'
import { Probe as Fixed } from './entries/fixed.ts'
import { name } from './setting.ts'
import { metrics } from './metrics.ts'
metrics.assemblyLoads = (metrics.assemblyLoads ?? 0) + 1
export default defineApplication((startup) => ({
  name,
  plugins: [plugin(Fixed, { autoStart: true })],
  sources: [{ directory: './entries', include: ['*.entry.ts'] }],
  externalPlugins: ${JSON.stringify([{ definition: { entry: entry('neighbor'), exportName: 'Probe' }, autoStart: true }])},
  prepare(){ metrics.setting = name; metrics.startup = startup }
}))
`
	await observed(() => writeFile(appFile, assembled))
	await control('apply')
	assert.equal(metrics.setting, 'one')
	const initial = await status()
	const startup = metrics.startup
	metrics.tick()
	const unchanged = metrics.stopped.length
	await observed(() => writeFile(fixed, fixedSource(2)))
	await control('apply')
	const afterImplementation = await status()
	assert.equal(afterImplementation.hostEpoch, initial.hostEpoch)
	assert.equal(metrics.startup, startup)
	assert.equal(metrics.assemblyLoads, 1)
	assert.deepEqual(metrics.stopped.slice(unchanged), ['fixed:1'])
	assert.equal(metrics.started.at(-1), 'fixed:2')
	metrics.tick()
	assert.deepEqual(metrics.deliveries, [1, 2])

	await observed(() => writeFile(setting, "export const name = 'two'"))
	await control('apply')
	const afterSetting = await status()
	assert.notEqual(afterSetting.hostEpoch, initial.hostEpoch)
	assert.equal(metrics.setting, 'two')
	assert.equal(metrics.assemblyLoads, 2)
	assert.equal(metrics.shared, 'two')
	// Vite's runner remembers old importers. Once the assembly drops this dependency,
	// a change to the remaining edge must only replace the plugin.
	const independent = assembled.replace(
		"import { name } from './setting.ts'",
		"const name = 'fixed'",
	)
	await observed(() => writeFile(appFile, independent))
	await control('apply')
	const shared = await status()
	await observed(() => writeFile(setting, "export const name = 'three'"))
	await control('apply')
	const detached = await status()
	assert.equal(detached.hostEpoch, shared.hostEpoch)
	assert.equal(metrics.shared, 'three')
	assert.equal(metrics.setting, 'fixed')

	// A new class that fails after admission is still the committed generation.
	const failedStart = fixedSource(3).replace(
		'metrics.started.push',
		"throw Error('init failed'); metrics.started.push",
	)
	await observed(() => writeFile(fixed, failedStart))
	const startFailure = await control('apply')
	assert.equal(startFailure.application.latestUpdate.outcome, 'applied-with-issues')
	assert.equal(startFailure.application.latestUpdate.phase, 'lifecycle')
	const afterFailure = await status()
	assert.equal(afterFailure.hostEpoch, shared.hostEpoch)
	assert.equal(metrics.stopped.at(-1), 'fixed:2')
	await observed(() => writeFile(fixed, fixedSource(4)))
	await control('apply')
	assert.equal(metrics.started.at(-1), 'fixed:4')

	// Compensation has to bind the last accepted implementation, even after in-place edits.
	await observed(() =>
		writeFile(
			appFile,
			assembled.replace('prepare(){', "prepare(){ throw Error('prepare failed');"),
		),
	)
	const brokenAssembly = await controlHmr({ target, action: 'apply' })
	assert.equal(brokenAssembly.run.state, 'failed')
	const restored = await status()
	assert.equal(restored.application.latestUpdate.outcome, 'restored-previous')
	assert.equal(metrics.started.filter((item) => item === 'fixed:4').length, 2)

	// Once the constructor escapes the selector, even a plugin-only edit must reassemble.
	const captured = assembled.replace('metrics.setting = name', 'metrics.setting = Fixed')
	await observed(() => writeFile(appFile, captured))
	await control('apply')
	const previous = await status()
	const oldClass = metrics.setting
	await observed(() => writeFile(fixed, fixedSource(5)))
	await control('apply')
	const afterCapture = await status()
	assert.notEqual(afterCapture.hostEpoch, previous.hostEpoch)
	assert.notEqual(metrics.setting, oldClass)

	// A schema change can change the transport of the very same deployment value.
	await symlink(
		join(workspace, 'packages/host/node_modules/valibot'),
		join(root, 'node_modules/valibot'),
		'dir',
	)
	const configured = (type) =>
		`import * as v from 'valibot'\nconst Config = v.object({ limit: v.optional(v.${type}()) })\n` +
		fixedSource(6)
			.replace(
				"import { BasePlugin, Plugin } from '@pluxel/core'",
				"import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'",
			)
			.replace(
				'async init() {',
				`static readonly [PLUXEL_SPEC] = { config: Config }
		private readonly config = this.$use.config(Config)
		async init() { metrics.limit = this.config.limit`,
			)
	const bound = assembled
		.replace('import { plugin,', 'import { fromEnv, plugin,')
		.replace(
			'plugin(Fixed, { autoStart: true',
			"plugin(Fixed, { config: { limit: fromEnv('PLUXEL_HMR_TEST_LIMIT') }, autoStart: true",
		)
	process.env.PLUXEL_HMR_TEST_LIMIT = '3'
	await observed(() => writeFile(fixed, configured('string')))
	await control('apply')
	assert.equal(metrics.started.at(-1), 'fixed:6')
	await observed(() => writeFile(appFile, bound))
	await control('apply')
	const beforeSchema = await status()
	assert.equal(metrics.limit, '3')
	await observed(() => writeFile(fixed, configured('number')))
	await control('apply')
	const afterSchema = await status()
	assert.notEqual(afterSchema.hostEpoch, beforeSchema.hostEpoch)
	assert.equal(metrics.limit, 3)

	// A node address can retain its constructor, whether read before return or
	// by a callback. Neither should force an independent selector to reassemble.
	const savedFile = join(root, 'entries/saved.ts')
	const pureFile = join(root, 'entries/pure.ts')
	await writeFile(savedFile, plugin('saved', 0))
	await writeFile(pureFile, plugin('pure', 0))
	await observed(() =>
		writeFile(
			appFile,
			`
import { plugin, defineApplication } from '@pluxel/host'
import { Probe as Saved } from './entries/saved.ts'
import { Probe as Pure } from './entries/pure.ts'
import { Probe as Fixed } from './entries/fixed.ts'
import { metrics } from './metrics.ts'
export default defineApplication(() => {
  const address = Saved.nodeAddress()
  return {
    plugins: [plugin(Saved), plugin(Pure, { autoStart: true }), plugin(Fixed)],
    prepare() {
      metrics.saved = address
      metrics.readAddress = () => Fixed.nodeAddress()
    }
  }
})
`,
		),
	)
	await control('apply')
	const mixed = await status()
	const firstAddress = metrics.saved
	const firstRead = metrics.readAddress()
	await observed(() => writeFile(pureFile, plugin('pure', 1)))
	await control('apply')
	const afterPure = await status()
	assert.equal(afterPure.hostEpoch, mixed.hostEpoch)
	assert.equal(metrics.started.at(-1), 'pure:1')

	await observed(() => writeFile(savedFile, plugin('saved', 1)))
	await control('apply')
	const afterSaved = await status()
	assert.notEqual(afterSaved.hostEpoch, mixed.hostEpoch)
	assert.notEqual(metrics.saved, firstAddress)
	assert.equal(metrics.readAddress(), firstRead)
	await observed(() => writeFile(fixed, fixedSource(7)))
	await control('apply')
	const afterCallback = await status()
	assert.notEqual(afterCallback.hostEpoch, afterSaved.hostEpoch)
	assert.notEqual(metrics.readAddress(), firstRead)
	await control('resume')

	closeControl()
	await server.close()
	assert.deepEqual([...metrics.stopped].sort(), [...metrics.started].sort())
	assert.deepEqual(await readdir(discovery), [])
	console.log('HMR_CONTROL_SMOKE_OK')
} finally {
	metrics.gate?.resolve()
	closeControl()
	try {
		await server?.close()
	} finally {
		delete globalThis.__pluxelHmrTest
		await rm(root, { recursive: true, force: true })
	}
}
