import { type ArgValues, define } from 'gunshi'
import { devStatusDefinition } from '../command-manifest'
import {
	devCommonArgs,
	validateCommandOptions,
	printDevFailure,
	printValue,
} from '@pluxel/agent-sdk/internal/cli'
import { listHosts } from '@pluxel/agent-sdk'

export const devStatusCommand = define({
	...devStatusDefinition,
	async run(ctx) {
		try {
			await validateCommandOptions(ctx)
			const values = ctx.values as ArgValues<typeof devCommonArgs>
			printValue(
				ctx.log,
				await listHosts({
					root: values.root,
					profile: values.profile,
					instance: values.instance,
				}),
			)
		} catch (error) {
			await printDevFailure(ctx.log, error)
		}
	},
})
