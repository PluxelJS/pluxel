import { relative, sep } from 'node:path'
import { define } from 'gunshi'
import { findPluginSourcesDefinition } from '../command-manifest'

export const findPluginSourcesCommand = define({
	...findPluginSourcesDefinition,
	async run(ctx) {
		if (ctx.explicit.root && !ctx.values.root) throw new Error('--root requires a directory')
		const entry = ctx.values['app-entry']
		if (ctx.explicit['app-entry'] && !entry) throw new Error('--app-entry requires a source file')
		const { findPluginSources } = await import('@pluxel/agent-sdk')
		const targets = [...(ctx.values.targets ?? []), ...ctx.rest]
		const root = ctx.values.root ?? process.cwd()
		const plugins = await findPluginSources(targets, {
			root,
			application: entry ? { root: '.', entry } : undefined,
		})
		if (ctx.values.json) {
			ctx.log(JSON.stringify(plugins, null, 2))
			return
		}
		if (plugins.length === 0) ctx.log('No plugin declarations found.')
		for (const { context, declaration, definition, kind, reference } of plugins) {
			const fromRoot = relative(context.root, declaration.file)
			const path = fromRoot.startsWith(`..${sep}`) ? declaration.file : fromRoot
			const sourceRoot =
				definition.entry.kind === 'source-entry'
					? `  app-root=${context.application?.root ?? context.root}`
					: ''
			ctx.log(
				`${path}:${declaration.start.line}:${declaration.start.column}  ${kind}${sourceRoot}  ${reference}`,
			)
		}
	},
})
