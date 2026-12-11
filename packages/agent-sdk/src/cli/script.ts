import { define, type ArgValues, type Command } from 'gunshi'
import {
	scriptRunDefinition,
	scriptRunArgs,
	scriptResultDefinition,
	scriptCancelDefinition,
	scriptReceiptArgs,
} from './manifest'
import { validateCommandOptions } from './options'
import { runScript, getScriptResult, cancelScript, HostClientError } from '../client'
import { ScriptExecutionError, scriptFailure } from '@pluxel/host/internal/agent/runtime'
import { parseInput, readBoundedFile } from '../client/dev'
import { readScriptCredentials } from './credentials'
import { readHostTarget } from './target'
import { readReceipt, savePreparedReceipt } from './receipt'
import { printFailure, printRun, printRunProgress } from './output'

type RunValues = ArgValues<typeof scriptRunArgs>
type ReceiptValues = ArgValues<typeof scriptReceiptArgs>

export const scriptRunCommand: Command<{ args: typeof scriptRunArgs }> = define<{
	args: typeof scriptRunArgs
}>({
	...scriptRunDefinition,
	async run(ctx) {
		try {
			await validateCommandOptions(ctx)
			const values = ctx.values as RunValues
			if (values.input !== undefined && values['input-file'] !== undefined)
				throw new ScriptExecutionError('invalid_input', 'Use one of --input and --input-file')
			const inputFile =
				values['input-file'] !== undefined ? await readBoundedFile(values['input-file']) : undefined
			const inputText = inputFile === undefined ? values.input : inputFile.toString('utf8')
			const result = await runScript({
				target: await readHostTarget(values),
				file: values.file,
				exportName: values.export,
				input: inputText === undefined ? undefined : parseInput(inputText),
				timeoutMs: Number(values.timeout),
				detach: values.detach,
				onPrepared: (receipt) => savePreparedReceipt(receipt, values['receipt-file']),
				onAccepted: ({ receipt }) => printRunProgress('accepted', receipt),
			})
			printRun(ctx.log, result.receipt, result.run, values.detach)
		} catch (error) {
			printFailure(
				ctx.log,
				error instanceof HostClientError
					? error.failure
					: scriptFailure(error, 'submission_failed'),
				error instanceof HostClientError ? error.receipt : undefined,
			)
		}
	},
})

function receiptCommand(
	definition: typeof scriptResultDefinition | typeof scriptCancelDefinition,
	operation: typeof getScriptResult,
): Command<{ args: typeof scriptReceiptArgs }> {
	return define<{ args: typeof scriptReceiptArgs }>({
		...definition,
		async run(ctx) {
			const values = ctx.values as ReceiptValues
			let receipt = values.receipt
			try {
				await validateCommandOptions(ctx)
				receipt = await readReceipt(values.receipt, values['receipt-file'])
				const options = values['credentials-file']
					? { credentials: await readScriptCredentials(values['credentials-file']) }
					: {}
				const result = await operation(receipt, options)
				printRun(ctx.log, result.receipt, result.run)
			} catch (error) {
				printFailure(
					ctx.log,
					error instanceof HostClientError ? error.failure : scriptFailure(error, 'query_failed'),
					error instanceof HostClientError ? error.receipt : receipt,
				)
			}
		},
	})
}
export const scriptResultCommand: Command<{ args: typeof scriptReceiptArgs }> = receiptCommand(
	scriptResultDefinition,
	getScriptResult,
)
export const scriptCancelCommand: Command<{ args: typeof scriptReceiptArgs }> = receiptCommand(
	scriptCancelDefinition,
	cancelScript,
)
