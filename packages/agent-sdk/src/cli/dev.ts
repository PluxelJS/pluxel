import { define, type Command } from 'gunshi'
import { devHmrDefinition } from './manifest'
import { DevClientError } from '../client/dev'
import { controlHmr } from '../client'
import { validateCommandOptions } from './options'
import { printDevFailure, printRun, printRunProgress } from './output'
import { savePreparedReceipt } from './receipt'

export const devHmrCommand: Command<{ args: typeof devHmrDefinition.args }> = define<{
	args: typeof devHmrDefinition.args
}>({
	...devHmrDefinition,
	async run(ctx) {
		try {
			await validateCommandOptions(ctx)
			const values = ctx.values
			if (values.action !== 'pause' && values.action !== 'apply' && values.action !== 'resume')
				throw new DevClientError('invalid_input', 'Expected HMR action pause, apply or resume')
			const result = await controlHmr({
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
			printRun(ctx.log, result.receipt, result.run, values.detach)
		} catch (error) {
			await printDevFailure(ctx.log, error)
		}
	},
})
