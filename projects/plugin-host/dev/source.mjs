import { fileURLToPath } from 'node:url'
import { findPluginSources, inspectPlugin } from '@pluxel/agent-sdk'

const root = fileURLToPath(new URL('..', import.meta.url))
const plugins = await findPluginSources(['./src/showcase'], {
	root,
	application: { root: '.', entry: 'src/app.ts' },
})
const studio = plugins.find((plugin) => plugin.exportName === 'ReportStudioPlugin')
if (!studio) throw new Error('ReportStudioPlugin was not found in src/showcase')
const report = await inspectPlugin(studio, {
	include: ['config', 'parts', 'dependencies', 'inputs', 'checks'],
})
console.log(JSON.stringify(report, null, 2))
