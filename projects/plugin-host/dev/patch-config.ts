import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
	findPluginSources,
	inspectPlugin,
	patchDeploymentConfig,
	readDeploymentFile,
	validateDeploymentFile,
	writeDeploymentFile,
	type DeploymentConfigPatch,
	type InspectionSection,
	type InspectionSourceLocation,
} from '@pluxel/agent-sdk'

// Restore the inherited tuning values for these two default nodes.
const tuning = [
	{
		packageName: '@pluxel/plugin-redis',
		exportName: 'RedisCacheBackendPlugin',
		field: 'scanCount',
	},
	{
		packageName: '@pluxel/plugin-rates',
		exportName: 'MemoryRatesBackendPlugin',
		field: 'maxIdentities',
	},
]
const { positionals, values } = parseArgs({
	options: { write: { type: 'boolean' }, application: { type: 'string' } },
	allowPositionals: true,
})
const [path, ...targets] = positionals
if (!path || targets.length === 0)
	throw new Error('Usage: patch-config.ts FILE TARGET... [--application BUILT_ENTRY] [--write]')

const root = fileURLToPath(new URL('..', import.meta.url))
const file = await readDeploymentFile(path)
const changes: DeploymentConfigPatch[] = []
for (const plugin of await findPluginSources(targets, { root })) {
	const { data } = await inspectPlugin(plugin, { include: ['config'] })
	console.log(plugin.reference, sourcePosition(plugin.declaration))
	for (const { schema } of complete(data.sections.config).declarations)
		console.log('  schema', sourcePosition(schema.declaration ?? schema.usage))

	const entry = plugin.definition.entry
	const rule = tuning.find(
		(target) =>
			entry.kind === 'package-root' &&
			entry.packageName === target.packageName &&
			plugin.exportName === target.exportName,
	)
	const nodes = file.nodesFor(plugin.definition)
	if (nodes.length === 0) console.log('  no entry in', file.file)
	for (const node of nodes) {
		const saved = rule && node.address.variant === 'default' ? node.locate([rule.field]) : undefined
		const at = saved ?? node.location
		console.log(' ', node.reference, `${file.file}:${at.line}:${at.column}`)
		if (rule && saved) changes.push({ node: node.address, remove: [[rule.field]] })
	}
}

const draft = await patchDeploymentConfig(file, changes)
console.log(draft.diff || 'No saved overrides to remove.')
const report = await validateDeploymentFile({
	root,
	file: draft.file,
	text: draft.text,
	application: values.application,
})
if (report.status === 'invalid' || (values.application && report.status !== 'valid')) {
	console.dir(report, { depth: null })
	throw new Error('Candidate failed the requested validation')
}
console.log('Document', report.document.status, '· application preflight', report.status)
if (values.write) await writeDeploymentFile(draft)

function complete<T>(section: InspectionSection<T>): T {
	if (section.status === 'unavailable') throw new Error(section.reason.message)
	if (section.status === 'partial') throw new Error(JSON.stringify(section.gaps))
	return section.value
}

function sourcePosition(location: InspectionSourceLocation) {
	return `${location.file}:${location.start.line}:${location.start.column}`
}
