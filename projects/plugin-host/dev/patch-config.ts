import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
	inspectPlugin,
	listPlugins,
	patchDeploymentConfig,
	readDeploymentFile,
	validateDeploymentFile,
	writeDeploymentFile,
	type DeploymentConfigPatch,
	type InspectionSection,
	type InspectionSourceLocation,
} from '@pluxel/agent-sdk'

// Restore the inherited tuning values for these two default nodes.
const tuning = new Map([
	['package:@pluxel/plugin-redis::RedisCacheBackendPlugin', 'scanCount'],
	['package:@pluxel/plugin-rates::MemoryRatesBackendPlugin', 'maxIdentities'],
])
const { positionals, values } = parseArgs({
	options: { write: { type: 'boolean' }, application: { type: 'string' } },
	allowPositionals: true,
})
const [path, ...packages] = positionals
if (!path || packages.length === 0)
	throw new Error('Usage: patch-config.ts FILE PACKAGE... [--application BUILT_ENTRY] [--write]')

const root = fileURLToPath(new URL('..', import.meta.url))
const file = await readDeploymentFile(path)
const changes: DeploymentConfigPatch[] = []
let cursor: string | undefined
do {
	const result = await listPlugins({ root, packages, cursor })
	const page = complete(result.data)
	for (const plugin of page.items) {
		const { data } = await inspectPlugin(plugin.definition, { root, include: ['config'] })
		console.log(plugin.reference, sourcePosition(plugin.declaration))
		for (const { schema } of complete(data.sections.config).declarations)
			console.log('  schema', sourcePosition(schema.declaration ?? schema.usage))

		const nodes = file.nodesFor(plugin.definition)
		if (nodes.length === 0) console.log('  no entry in', file.file)
		for (const node of nodes) {
			const field = tuning.get(node.reference)
			const saved = field ? node.locate([field]) : undefined
			const at = saved ?? node.location
			console.log(' ', node.reference, `${file.file}:${at.line}:${at.column}`)
			if (field && saved) changes.push({ node: node.reference, remove: [[field]] })
		}
	}
	cursor = page.nextCursor ?? undefined
} while (cursor)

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
