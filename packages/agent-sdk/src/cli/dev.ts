import { type ArgValues, type CommandContext, define } from 'gunshi'
import { devCommonArgs, devHmrArgs, devHmrDefinition, devInstancesDefinition } from './manifest'
import { DevClientError } from '../client/dev'
import { listHosts, controlHmr } from '../client'
import { validateCommandOptions } from './options'
import { printDevFailure, printRun, printRunProgress, printValue } from './output'
import { savePreparedReceipt } from './receipt'

type DevCommandContext = Pick<
	CommandContext,
	'args' | 'tokens' | 'log' | 'positionals' | 'commandPath'
>

async function printResult<T>(
	ctx: DevCommandContext,
	action: () => Promise<T>,
	print: (value: T) => void = (value) => printValue(ctx.log, value),
) {
	try {
		await validateCommandOptions(ctx)
		print(await action())
	} catch (error) {
		await printDevFailure(ctx.log, error)
	}
}

export const devInstancesCommand = define({
	...devInstancesDefinition,
	async run(ctx) {
		await printResult(ctx, async () => {
			const values = ctx.values as ArgValues<typeof devCommonArgs>
			const discovery = await listHosts({
				root: values.root,
				profile: values.profile,
				instance: values.instance,
			})
			return discovery.instances
		})
	},
})

export const devHmrCommand = define({
	...devHmrDefinition,
	async run(ctx) {
		const values = ctx.values as ArgValues<typeof devHmrArgs>
		await printResult(
			ctx,
			async () => {
				if (values.action !== 'pause' && values.action !== 'apply' && values.action !== 'resume')
					throw new DevClientError('invalid_input', 'Expected HMR action pause, apply or resume')
				return controlHmr({
					target: {
						root: values.root,
						profile: values.profile,
						instance: values.instance,
					},
					action: values.action,
					timeoutMs: Number(values.timeout),
					detach: values.detach,
					onPrepared: (receipt) => savePreparedReceipt(receipt, values['receipt-file']),
					onAccepted: ({ receipt }) => printRunProgress('accepted', receipt),
				})
			},
			(value) => printRun(ctx.log, value.receipt, value.run, values.detach),
		)
	},
})
