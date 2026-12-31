import { resolve } from 'node:path'
import { define, type Command } from 'gunshi'
import { parsePluginDefinitionReference } from '@pluxel/core'
import { ScriptExecutionError, scriptFailure } from '@pluxel/host/internal/agent/runtime'
import { HostClientError, syncControl } from '../client'
import { parseControlSyncSelection, type ControlSyncSelection } from '../client/control-selection'
import { resolveDevSelection } from '../client/project'
import { controlSyncDefinition } from './manifest'
import { validateCommandOptions } from './options'
import { printFailure, printValue } from './output'
import { readHostTarget } from './target'

/** CLI references are the text representation of the client's standard definition addresses. */
function parseControlSyncArgs(
	values: Readonly<{ 'package-name'?: string; definition?: string }>,
): ControlSyncSelection {
	let definition
	try {
		if (values.definition !== undefined)
			definition = parsePluginDefinitionReference(values.definition)
	} catch (error) {
		throw new ScriptExecutionError(
			'invalid_input',
			error instanceof Error ? error.message : 'Invalid canonical definition reference',
		)
	}
	return parseControlSyncSelection({ packageName: values['package-name'], definition })
}

export const controlSyncCommand: Command<{ args: typeof controlSyncDefinition.args }> = define<{
	args: typeof controlSyncDefinition.args
}>({
	...controlSyncDefinition,
	async run(ctx) {
		try {
			await validateCommandOptions(ctx)
			const selection = parseControlSyncArgs(ctx.values)
			let target = await readHostTarget(ctx.values)
			let out = ctx.values.out
			if (target.endpoint === undefined && out === undefined) {
				const dev = await resolveDevSelection(target)
				target =
					dev.project.profile !== undefined
						? {
								root: dev.project.workspace,
								profile: dev.project.profile,
								instance: target.instance,
							}
						: {
								root: dev.root,
								instance: target.instance,
							}
				out = resolve(dev.root, '.pluxel/control')
			}
			const value = await syncControl({ ...selection, target, out: out ?? '.pluxel/control' })
			printValue(ctx.log, value)
		} catch (error) {
			printFailure(
				ctx.log,
				error instanceof HostClientError
					? error.failure
					: scriptFailure(error, 'control_sync_failed'),
			)
		}
	},
})
