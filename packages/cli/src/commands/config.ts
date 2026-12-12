import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { define } from 'gunshi'
import type { DeploymentValidationReport } from '@pluxel/agent-sdk'
import {
	configEffectiveDefinition,
	configSchemaDefinition,
	configValidateDefinition,
} from '../command-manifest'

async function configEnvironment(values: { env?: boolean; 'env-file'?: string }, root: string) {
	const overlay = values['env-file']
		? parseEnv(await readFile(resolve(root, values['env-file']), 'utf8'))
		: undefined
	return { ...(values.env === false ? {} : process.env), ...overlay }
}

function formatConfigReport(result: DeploymentValidationReport): string {
	const issue = (item: { message: string; line?: number; column?: number }) =>
		`${result.file}${item.line ? `:${item.line}:${item.column}` : ''} ${item.message}`
	const lines = [`${result.file} — document ${result.document.status}`]
	if (result.document.status === 'invalid') lines.push(issue(result.document.issue))
	lines.push(`Host policy — ${result.policy.status}`)
	if (result.policy.status === 'invalid') lines.push(...result.policy.issues.map(issue))
	if (result.policy.status === 'unverified') lines.push(result.policy.reason)
	for (const node of result.nodes) {
		lines.push(`${node.node} — ${node.status}`)
		if (node.status === 'invalid') lines.push(...node.issues.map(issue))
		if (node.status === 'unverified') lines.push(node.reason)
	}
	for (const secret of result.unverifiedSecrets)
		lines.push(`  unverified secret ${secret.node} ${secret.path.join('.')}`)
	for (const vault of result.unverifiedVault)
		lines.push(`${vault.node} — Vault ${vault.source} binding unverified (${vault.reason})`)
	return lines.join('\n')
}

export const validateCommand = define({
	...configValidateDefinition,
	async run(ctx) {
		const root = resolve(ctx.values.root)
		const { validateDeploymentFile } = await import('@pluxel/agent-sdk')
		const result = await validateDeploymentFile({
			root,
			file: ctx.values.file,
			application: ctx.values.application,
			env: await configEnvironment(ctx.values, root),
		})
		ctx.log(
			ctx.values.format === 'text' ? formatConfigReport(result) : JSON.stringify(result, null, 2),
		)
		if (result.status === 'invalid' || (ctx.values.strict && result.status === 'unverified'))
			process.exitCode = 1
	},
})

export const configEffectiveCommand = define({
	...configEffectiveDefinition,
	async run(ctx) {
		const root = resolve(ctx.values.root)
		const { validateDeploymentFile } = await import('@pluxel/agent-sdk')
		const result = await validateDeploymentFile({
			root,
			file: ctx.values.file,
			node: ctx.values.node,
			application: ctx.values.application,
			env: await configEnvironment(ctx.values, root),
			includeEffective: true,
		})
		ctx.log(JSON.stringify(result, null, 2))
		if (!result.nodes[0]?.effective || result.status === 'invalid') process.exitCode = 1
	},
})

export const configSchemaCommand = define({
	...configSchemaDefinition,
	async run(ctx) {
		const root = resolve(ctx.values.root)
		const { readDeploymentConfigSchema } = await import('@pluxel/agent-sdk')
		const result = await readDeploymentConfigSchema({
			root,
			node: ctx.values.node,
			application: ctx.values.application,
			env: await configEnvironment(ctx.values, root),
		})
		ctx.log(JSON.stringify(result, null, 2))
	},
})
