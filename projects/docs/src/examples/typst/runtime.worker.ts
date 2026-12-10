import { definePortableApplication } from '@pluxel/host/application'
import { portablePlugin, startEmbeddedHost, type PluginHost } from '@pluxel/host/embedded'
import { TypstPlugin } from '@pluxel/plugin-typst/wasm'
import compilerWasmUrl from '@myriaddreamin/typst-ts-web-compiler/wasm?url&no-inline'
import rendererWasmUrl from '@myriaddreamin/typst-ts-renderer/wasm?url&no-inline'
import exampleFont from '../../../.cache/typst-example/example.ttf?inline'
import fullFontUrl from '../../assets/fonts/LXGWWenKai-Regular.ttf?url&no-inline'
import { ReportPlugin } from './report-plugin'
import { ThemePlugin } from './theme-plugin'
// The transformed variant is still TypeScript when Rolldown filters module IDs.
import { ThemePlugin as ColorThemePlugin } from './theme-plugin?example-theme=color&lang.ts'
import {
	startupTimeoutMs,
	type ExampleFont,
	type ExampleRequest,
	type ExampleResponse,
	type ThemeVersion,
} from './protocol'

let host: PluginHost | undefined
let starting: Promise<void> | undefined
let replacing: Promise<void> | undefined

function send(message: ExampleResponse) {
	postMessage(message)
}

async function start(font: ExampleFont) {
	// The Worker owns the local file URL until termination.
	const fontUrls =
		font === 'full'
			? [new URL(fullFontUrl, self.location.href).href]
			: font === 'example'
				? [exampleFont]
				: [exampleFont, URL.createObjectURL(font)]
	const application = definePortableApplication(() => ({
		plugins: [
			portablePlugin(TypstPlugin, {
				startTimeoutMs: startupTimeoutMs,
				config: {
					compilerWasmUrl: new URL(compilerWasmUrl, self.location.href).href,
					rendererWasmUrl: new URL(rendererWasmUrl, self.location.href).href,
					fontUrls,
				},
			}),
			portablePlugin(ThemePlugin),
			portablePlugin(ReportPlugin, { autoStart: true }),
		],
	}))

	host = await startEmbeddedHost(application)
	const status = await host.status()
	if (status.summary.running !== 3) {
		throw new Error(
			status.statuses.flatMap((entry) => entry.issues.map((issue) => issue.message)).join('\n') ||
				'插件未全部启动。',
		)
	}
	send({ type: 'ready', plugins: status.statuses.map((entry) => entry.rootExportName) })
}

async function replace(theme: ThemeVersion) {
	await starting
	if (!host) throw new Error('Host 尚未启动。')
	const report = await host.updateCatalog([
		TypstPlugin,
		theme === 'color' ? ColorThemePlugin : ThemePlugin,
		ReportPlugin,
	])
	if (report.reconciliation.length > 0)
		throw new Error(report.reconciliation.map((issue) => issue.message).join('\n'))
	if (report.core.status !== 'committed') throw new Error('插件代码未发生替换。')
	const { pluginChanges, lifecycleReport } = report.core.summary
	if (!lifecycleReport.ok)
		throw new Error(lifecycleReport.issues.map((issue) => issue.message).join('\n'))
	const status = await host.status()
	if (status.summary.running !== 3) throw new Error('热替换后插件未全部运行。')
	const changed = new Set(
		pluginChanges.availabilityChanged.map((node) => node.definition.exportName),
	)
	send({
		type: 'replaced',
		theme,
		catalogRevision: report.catalogRevision,
		replaced: pluginChanges.replaced.map(({ to }) => to.definition.exportName),
		restarted: pluginChanges.restarted.map((node) => node.definition.exportName),
		retained: status.statuses
			.filter((entry) => !changed.has(entry.rootExportName))
			.map((entry) => entry.rootExportName),
	})
}

async function failed(error: unknown) {
	try {
		await host?.close()
	} finally {
		send({
			type: 'error',
			message: error instanceof Error ? error.message : String(error),
			fatal: true,
		})
	}
}

addEventListener('message', (event: MessageEvent<ExampleRequest>) => {
	if (event.data.type === 'start' && !starting) {
		starting = start(event.data.font).catch(failed)
	} else if (event.data.type === 'replace') {
		replacing = replace(event.data.theme).catch(failed)
	} else if (event.data.type === 'stop') {
		void (async () => {
			try {
				await starting
				await replacing
				await host?.close()
				send({ type: 'stopped' })
			} catch (error) {
				send({
					type: 'error',
					message: error instanceof Error ? error.message : String(error),
					fatal: true,
				})
			}
		})()
	}
})
