import { fileURLToPath } from 'node:url'
import { findPluginSources, inspectPlugin } from '@pluxel/agent-sdk'

const root = fileURLToPath(new URL('..', import.meta.url))
const plugins = await findPluginSources(['@example/todo-plugin'], {
	root,
	application: { root: 'host', entry: 'src/app.ts' },
})
const todo = plugins.find((plugin) => plugin.exportName === 'TodoPlugin')
if (!todo) throw new Error('TodoPlugin was not found in @example/todo-plugin')
const report = await inspectPlugin(todo, {
	include: ['config', 'parts', 'inputs', 'checks'],
})
console.log(JSON.stringify(report, null, 2))
