import { resolve } from 'node:path'
import { define } from 'gunshi'
import { loadOfficialCapability } from '../capability-loader'
import { configValidateDefinition } from '../command-manifest'

export const validateCommand = define({
	...configValidateDefinition,
	async run(ctx) {
		const root = resolve(ctx.values.root)
		const { validateDeploymentFile } = await loadOfficialCapability('host-config', { cwd: root })
		const result = await validateDeploymentFile({
			root,
			file: ctx.values.file,
			application: ctx.values.application,
			env: process.env,
		})
		ctx.log(JSON.stringify(result, null, 2))
		if (
			result.document.status === 'invalid' ||
			result.nodes.some((node) => node.status === 'invalid')
		)
			process.exitCode = 1
	},
})
