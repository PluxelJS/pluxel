import assert from 'node:assert/strict'
import { mkdtemp, mkdir, symlink, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'vite'
import { request as httpRequest } from 'node:http'

const workspace = fileURLToPath(new URL('../../../', import.meta.url))
const capnwebPackage = JSON.parse(
	await readFile(join(workspace, 'packages/workbench/node_modules/capnweb/package.json'), 'utf8'),
)
const root = await mkdtemp(join(tmpdir(), 'pluxel-independent-workbench-'))
const loaded = []
const hook = registerHooks({
	load(url, context, next) {
		loaded.push(url)
		return next(url, context)
	},
})
const { vitePreset } = await import('@pluxel/services/vite')
const { workbenchArtifacts } = await import('../dist/vite.mjs')
const { WorkbenchHost, createWorkbenchArtifactHandler } = await import('../dist/server.mjs')
const { readHostRecentUpdates } = await import('@pluxel/host/internal')
const diagnostics = []
let server, instance
const until = async (predicate) => {
	const deadline = Date.now() + 20000
	while (!predicate()) {
		if (Date.now() > deadline)
			throw new Error(
				'Workbench fixture timed out ' +
					JSON.stringify(
						instance
							? {
									catalog: instance.catalog(),
									layout: instance.ctx.service(WorkbenchHost).registry.getLayout({
										definition: instance.catalog().entries[0].address,
										variant: 'default',
									}),
								}
							: {
									diagnostics: diagnostics.slice(-10).map((record) => ({
										message: record.message,
										error: record.properties.error?.message,
									})),
								},
					),
			)
		await delay(40)
	}
}
const write = (name, source) => writeFile(join(root, name), source)
const writeTranslationSettings = (pathPattern) =>
	write(
		'project.inlang/settings.json',
		JSON.stringify({
			baseLocale: 'en',
			locales: ['en', 'zh-CN'],
			modules: ['./message-format.js'],
			'plugin.inlang.messageFormat': { pathPattern },
		}),
	)
function viewSource(marker) {
	return `import { createWorkbenchRenderer } from '@pluxel/workbench/react'
import { resolveLocale } from '#i18n'
import { m } from '#i18n/messages'
import { UI } from './definition'
const page = createWorkbenchRenderer(UI.page)
export default page.render(function View() { return ${JSON.stringify(marker)} + m.heading({}, { locale: resolveLocale('zh-CN') }) })
`
}
try {
	await mkdir(join(root, 'node_modules/@pluxel'), { recursive: true })
	await mkdir(join(root, 'node_modules/@mantine'), { recursive: true })
	await mkdir(join(root, 'node_modules/@module-federation'), { recursive: true })
	await symlink(
		join(workspace, 'packages/workbench/node_modules/@module-federation/bridge-react'),
		join(root, 'node_modules/@module-federation/bridge-react'),
		'dir',
	)
	for (const name of ['core', 'host', 'workbench', 'services'])
		await symlink(
			join(workspace, 'packages', name),
			join(root, 'node_modules/@pluxel', name),
			'dir',
		)
	for (const name of ['react', 'react-dom', '@mantine/core', '@mantine/hooks'])
		await symlink(
			join(workspace, 'packages/workbench/node_modules', name),
			join(root, 'node_modules', name),
			'dir',
		)
	await write(
		'package.json',
		JSON.stringify({
			name: '@test/independent-workbench',
			type: 'module',
			exports: { '.': './plugin.ts' },
			imports: {
				'#i18n': './.pluxel/i18n/index.js',
				'#i18n/messages': './.pluxel/i18n/messages.js',
			},
			peerDependencies: { capnweb: capnwebPackage.version },
			devDependencies: { capnweb: capnwebPackage.version },
		}),
	)
	await mkdir(join(root, 'project.inlang'))
	await mkdir(join(root, 'locales'))
	await write(
		'message-format.js',
		await readFile(new URL(import.meta.resolve('@inlang/plugin-message-format')), 'utf8'),
	)
	await writeTranslationSettings('./locales/{locale}.json')
	await write('locales/en.json', JSON.stringify({ heading: 'Original heading' }))
	await write('guide.md', '# First guide\n')
	await write('view.ts', viewSource('first renderer'))
	await write(
		'definition.ts',
		`import { definePluginRef } from '@pluxel/core';import { workbench } from '@pluxel/workbench';import type { Viewer } from './plugin';
const ViewerRef = definePluginRef<Viewer>();
export const UI = workbench.define({
 owner: ViewerRef,
 moduleUrl: import.meta.url,
 entries: {
  guide: workbench.content({document: './guide.md',placement: { kind: 'tab',label:'Guide'}}),
  page: workbench.view({renderer:'./view.ts',placement:{ kind: 'tab',label:'Page'}})
 },
});`,
	)
	await write(
		'plugin.ts',
		`import { BasePlugin, Plugin } from '@pluxel/core';import { Workbench } from '@pluxel/workbench';import { RpcTarget } from 'capnweb';import { UI } from './definition';
class Page extends RpcTarget {released=false;value(){return 42}isReleased(){return this.released}[Symbol.dispose](){this.released=true}}
@Plugin() export class Viewer extends BasePlugin {init(){this.ctx.service(Workbench).publish(UI,{page:()=>new Page()})}}
`,
	)
	await symlink(
		join(workspace, 'packages/workbench/node_modules/capnweb'),
		join(root, 'node_modules/capnweb'),
		'dir',
	)
	await mkdir(join(root, 'host'))
	await write(
		'host/package.json',
		JSON.stringify({
			name: 'fixture-host',
			type: 'module',
			dependencies: { capnweb: capnwebPackage.version },
		}),
	)
	await write(
		'host/app.ts',
		`import { plugin, defineHostApplication } from '@pluxel/host';import { Viewer } from '../plugin';import { workbenchService } from '@pluxel/workbench/service';import { workbenchShellHttp } from '@pluxel/workbench/shell';import { elysia } from '@pluxel/services/elysia';
export default defineHostApplication(({bindings}) => ({plugins:[plugin(Viewer, {autoStart:true})],coreConfig:{logtape:{input:{
 sinks:{capture:bindings.captureLog},
 loggers:[{category:['pluxel','runtime'],sinks:['capture'],lowestLevel:'error'},{category:['logtape','meta'],lowestLevel:null}]
},options:{profile:'fixture'}}},services:[elysia(),workbenchService(),workbenchShellHttp({uiBasePath:'/admin'})]}))`,
	)
	server = await createServer({
		root,
		configFile: false,
		logLevel: 'error',
		server: { port: 0, host: '127.0.0.1' },
		plugins: [
			vitePreset({
				entry: 'host/app.ts',
				bindings: { captureLog: (record) => diagnostics.push(record) },
			}),
			workbenchArtifacts({ cacheDir: join(root, '.pluxel/artifacts') }),
			{
				name: 'test:borrow-host',
				api: {
					pluxelHost: {
						attach({ host: borrowedHost }) {
							instance = borrowedHost
						},
					},
				},
			},
		],
	})
	await server.listen()
	const listenAddress = server.httpServer?.address()
	assert.ok(listenAddress && typeof listenAddress === 'object')
	const origin = `http://127.0.0.1:${listenAddress.port}`
	const readLayout = (hostInstance, addr) => {
		const backend = hostInstance.ctx.service(WorkbenchHost)
		const s = backend.createSession({ provider: 'fixture', subject: 'reader' }, () => {})
		try {
			return s.target.layoutDto({ target: addr })
		} finally {
			s.dispose()
		}
	}
	await until(
		() =>
			instance &&
			readLayout(instance, {
				definition: instance.catalog().entries[0].address,
				variant: 'default',
			}).entries.length === 2,
	)
	const shellPage = await new Promise((resolve, reject) => {
		const request = httpRequest(
			new URL('/admin', origin),
			{
				headers: {
					accept: 'text/html',
					'sec-fetch-mode': 'navigate',
					'sec-fetch-dest': 'document',
				},
			},
			(response) => {
				const chunks = []
				response.on('data', (chunk) => chunks.push(chunk))
				response.on('end', () =>
					resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }),
				)
				response.on('error', reject)
			},
		)
		request.on('error', reject)
		request.end()
	})
	assert.equal(shellPage.status, 200)
	const shellHtml = shellPage.body
	const entryUrl = shellHtml.match(/<script[^>]+src="([^"]*\/assets\/client-[^"]+\.js)"/)?.[1]
	assert.ok(entryUrl, 'packaged Shell document selects its declared entry')
	const shellEntry = await fetch(new URL(entryUrl, origin))
	assert.equal(shellEntry.status, 200)
	assert.match(shellEntry.headers.get('content-type') ?? '', /javascript/)
	const backend = instance.ctx.service(WorkbenchHost)
	const original = instance
	const target = instance.catalog().entries[0].address
	const address = { definition: target, variant: 'default' }
	const session = backend.createSession({ provider: 'fixture', subject: 'reader' }, () => {})
	const layout = session.target.layoutDto({ target: address })
	const guide = layout.entries.find((entry) => entry.descriptor.kind === 'content')
	assert.ok(guide)
	const opened = await session.target.openEntry({
		layoutRevision: layout.revision,
		target: address,
		descriptor: guide.descriptor,
	})
	assert.equal(opened.ok, true)
	await delay(150)
	await write('guide.md', '# Updated guide\n')
	await until(() => session.signal.aborted === true)
	assert.equal(instance, original, 'artifact-only updates keep the same Host')
	assert.equal(session.signal.aborted, true, 'new artifact invalidates old sessions')
	await until(() =>
		readLayout(instance, {
			definition: instance.catalog().entries[0].address,
			variant: 'default',
		}).entries.some((entry) => entry.federatedViewRef),
	)
	const firstPage = readLayout(instance, {
		definition: instance.catalog().entries[0].address,
		variant: 'default',
	}).entries.find((entry) => entry.federatedViewRef)
	// Opening a source Plugin's RpcTarget must use the backend's native Cap'n Web identity.
	const viewSession = backend.createSession({ provider: 'fixture', subject: 'reader' }, () => {})
	const viewLayout = viewSession.target.layoutDto({ target: address })
	const view = viewLayout.entries.find((entry) => entry.federatedViewRef)
	assert.ok(view)
	const openedView = await viewSession.target.openEntry({
		layoutRevision: viewLayout.revision,
		target: address,
		descriptor: view.descriptor,
	})
	assert.equal(openedView.ok, true, JSON.stringify(openedView))
	assert.equal(openedView.value.kind, 'local')
	assert.equal(openedView.value.api.value(), 42, 'independent publisher RPC target is callable')
	assert.equal(openedView.value.api.isReleased(), false)
	viewSession.dispose()
	assert.equal(viewSession.signal.aborted, true, 'closing View releases its session')
	assert.equal(
		openedView.value.api.isReleased(),
		true,
		'closing View releases the publisher target',
	)
	const handler = createWorkbenchArtifactHandler(instance.ctx)
	const artifact = await handler(
		new Request(new URL(firstPage.federatedViewRef.manifestUrl, 'http://fixture')),
	)
	assert.equal(artifact.status, 200)
	const cached = await handler(
		new Request(new URL(firstPage.federatedViewRef.manifestUrl, 'http://fixture'), {
			headers: { 'if-none-match': artifact.headers.get('etag') },
		}),
	)
	assert.equal(cached.status, 304)
	const pageRevision = firstPage.federatedViewRef.buildRevision
	await write('view.ts', 'export default function Broken( {\n')
	await until(
		() => readHostRecentUpdates(instance.ctx)?.latestUpdate()?.outcome === 'retained-previous',
	)
	const rejected = readHostRecentUpdates(instance.ctx).latestUpdate()
	assert.equal(rejected.phase, 'artifacts')
	assert.match(rejected.error.message, /cannot verify renderer dependency.*view\.ts/)
	assert.equal(instance, original)
	assert.equal(
		readLayout(instance, address).entries.find((entry) => entry.federatedViewRef)?.federatedViewRef
			.buildRevision,
		pageRevision,
	)
	assert.ok(
		diagnostics.some((record) =>
			record.properties.error?.message?.includes('cannot verify renderer dependency'),
		),
		'semantic HMR errors reach the selected Host logger',
	)
	// A valid semantic plan with an unavailable CSS import fails in the background producer instead.
	await write('view.ts', "import './missing.css'\n" + viewSource('unbuildable renderer'))
	await until(() =>
		readLayout(instance, address).entries.some(
			(entry) => entry.federatedViewUnavailable?.reason === 'failed',
		),
	)
	const previousArtifact = await handler(
		new Request(new URL(firstPage.federatedViewRef.manifestUrl, 'http://fixture')),
	)
	assert.equal(
		previousArtifact.status,
		200,
		'accepted immutable artifacts remain readable after a failed successor',
	)
	await write('view.ts', viewSource('second renderer'))
	await until(() =>
		readLayout(instance, {
			definition: instance.catalog().entries[0].address,
			variant: 'default',
		}).entries.some(
			(entry) => entry.federatedViewRef?.buildRevision !== pageRevision && entry.federatedViewRef,
		),
	)
	assert.equal(instance, original)
	const viewRevision = () =>
		readLayout(instance, address).entries.find((entry) => entry.federatedViewRef)?.federatedViewRef
			.buildRevision
	const untranslated = viewRevision()
	assert.ok(untranslated)
	const localized = 'locales/zh-CN.json'
	const writeTranslation = async (heading) => {
		const previous = viewRevision()
		await write(localized, JSON.stringify({ heading }))
		await until(() => viewRevision() && viewRevision() !== previous)
		assert.equal(instance, original, 'a renderer translation refresh keeps the same Host')
	}
	await writeTranslation('初始标题')
	await writeTranslation('更新标题')
	await rm(join(root, localized))
	await until(() => viewRevision() === untranslated)
	const relocated = 'relocated-locales/zh-CN.json'
	await mkdir(join(root, 'relocated-locales'))
	await write('relocated-locales/en.json', JSON.stringify({ heading: 'Moved heading' }))
	await write(relocated, '{')
	await writeTranslationSettings('./relocated-locales/{locale}.json')
	await until(() => {
		const report = readHostRecentUpdates(instance.ctx)?.latestUpdate()
		return report?.outcome === 'retained-previous' && /\[pluxel:i18n\]/.test(report.error.message)
	})
	assert.equal(viewRevision(), untranslated)
	await write(relocated, JSON.stringify({ heading: '恢复后的标题' }))
	await until(() => viewRevision() && viewRevision() !== untranslated)
	assert.equal(instance, original)
	const lastSession = backend.createSession({ provider: 'fixture', subject: 'reader' }, () => {})
	await server.close()
	server = undefined
	assert.equal(lastSession.signal.aborted, true)
	assert.equal(
		loaded.some((url) => /packages\/runtime\/|@pluxel[+/]runtime/.test(url)),
		false,
		'independent Workbench does not load Runtime',
	)
	console.log('INDEPENDENT_WORKBENCH_VITE_OK')
} finally {
	await server?.close()
	hook.deregister()
	await rm(root, { recursive: true, force: true })
}
