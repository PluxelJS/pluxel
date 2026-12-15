import { realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { discoverCliCheckout } from '../source/registry'
import { define } from 'gunshi'
import { loadOfficialCapability } from '../capability-loader'
import { lintCommandDefinition } from '../command-manifest'

export const lintCommand = define({
	...lintCommandDefinition,
	async run(ctx) {
		const root = resolve(ctx.values.root)
		// The framework root delegates its tools to this checkout's CLI package. Consumer
		// workspaces use the owner installed in the selected project.
		const ownWorkspace =
			(ctx.values.workspace || ctx.values.rules) &&
			Object.values(discoverCliCheckout(import.meta.url)).includes(realpathSync(root))
		const cwd = ownWorkspace ? dirname(fileURLToPath(import.meta.url)) : root
		const { lintPluginPackage, lintWorkspace, pluxelRulePolicy } = await loadOfficialCapability(
			'rolldown-lint',
			{ cwd },
		)
		if (ctx.values.rules) {
			console.table(pluxelRulePolicy)
			return
		}
		if (ctx.values.workspace) {
			const count = await lintWorkspace(root, Boolean(ctx.values.fix), ctx.log, {
				scope: ctx.values.scope,
			})
			ctx.log(`[lint] Verified ${count} package${count === 1 ? '' : 's'} in ${root}`)
			return
		}
		await lintPluginPackage({ root, fix: Boolean(ctx.values.fix), log: ctx.log })
		ctx.log(`[lint] Verified Plugin source and peer declarations in ${root}`)
	},
})
