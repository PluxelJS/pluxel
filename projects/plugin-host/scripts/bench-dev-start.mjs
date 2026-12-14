import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { vitePreset } from '@pluxel/services/vite'
import { createServer, normalizePath } from 'vite'

const root = resolve(import.meta.dirname, '..')
const entry = normalizePath(resolve(root, 'src/app.ts'))
const dataRoot = await mkdtemp(join(tmpdir(), 'pluxel-dev-start-'))
process.env.PLUXEL_DATA_ROOT = dataRoot
process.env.PLUXEL_HOST_BIND = '127.0.0.1'
delete process.env.PLUXEL_HOST_PORT
delete process.env.PORT

try {
	const runs = []
	for (const run of ['first', 'warm 1', 'warm 2', 'warm 3']) runs.push(await measure(run))
	console.table(runs)
} finally {
	await rm(dataRoot, { recursive: true, force: true })
}

async function measure(run) {
	let firstLoad, attached, settled, outcome, inputs, host
	const start = performance.now()
	const elapsed = () => Math.round(performance.now() - start)
	const server = await createServer({
		root,
		configFile: false,
		envFile: false,
		logLevel: 'error',
		server: { host: '127.0.0.1', port: 0 },
		optimizeDeps: { noDiscovery: true, include: [] },
		ssr: { noExternal: ['@opentelemetry/resources'] },
		plugins: [
			vitePreset({
				entry,
				scripts: true,
				onUpdateSettled(update) {
					settled ??= elapsed()
					outcome ??= update.outcome
				},
			}),
			{
				name: 'measure-dev-start',
				load(id) {
					if (id === entry) firstLoad ??= elapsed()
				},
				api: {
					pluxelHost: {
						attach(context) {
							attached = elapsed()
							inputs = new Set(context.catalog.modules).size
							host = context.host
						},
					},
				},
			},
		],
	})
	try {
		if (!host || outcome !== 'applied' || firstLoad === undefined)
			throw new Error(`Incomplete startup in ${run} (${outcome ?? 'no update'})`)
		await server.listen()
		const listenMs = elapsed()
		const { statuses, summary } = await host.status()
		const unhealthy = statuses.filter(
			(item) => item.desiredState !== item.lifecycleState || item.issues.length > 0,
		)
		if (summary.running === 0 || unhealthy.length > 0) {
			throw new Error(
				`Unhealthy startup in ${run}: ${unhealthy.map((item) => item.displayName).join(', ')}`,
			)
		}
		const files = [...server.environments.pluxel.moduleGraph.fileToModulesMap.keys()]
		return {
			run,
			inputs,
			files: files.length,
			thirdParty: files.filter((file) => file.includes('/node_modules/')).length,
			running: summary.running,
			beforeEntryMs: firstLoad,
			entryToAttachMs: attached - firstLoad,
			attachToSettledMs: settled - attached,
			settledMs: settled,
			listenMs,
		}
	} finally {
		await server.close()
	}
}
