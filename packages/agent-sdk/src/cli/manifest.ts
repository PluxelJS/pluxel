import { lazy, type SubCommandable } from 'gunshi'

// Gunshi resolves selected lazy loaders even for help; import command bodies only when run.

const scriptConnectionArgs = {
	'credentials-file': {
		type: 'string',
		description: 'Private JSON file containing password, code or session cookie',
	},
} as const
const receiptFileArg = {
	type: 'string',
	description: 'Save the original receipt to a new private file before submitting the operation',
} as const

export const devCommonArgs = {
	profile: {
		type: 'string',
		description: 'Named pluxel.dev profile; defaults to configured default or the sole profile',
	},
	root: {
		type: 'string',
		description:
			'Target Vite root or package directory declaring pluxel.dev (defaults to searching from current directory)',
	},
	instance: {
		type: 'string',
		description: 'Exact running instance when a Vite root has multiple consoles',
	},
} as const

const executionArgs: {
	readonly detach: {
		readonly type: 'boolean'
		readonly default: false
		readonly description: string
	}
	readonly 'receipt-file': typeof receiptFileArg
	readonly timeout: {
		readonly type: 'string'
		readonly default: '30000'
		readonly description: string
	}
} = {
	detach: { type: 'boolean', default: false, description: 'Return the receipt without waiting' },
	'receipt-file': receiptFileArg,
	timeout: {
		type: 'string',
		default: '30000',
		description: 'Cooperative operation deadline in milliseconds (1–300000)',
	},
} as const

export const hostTargetArgs: typeof devCommonArgs &
	typeof scriptConnectionArgs & {
		readonly endpoint: {
			readonly type: 'string'
			readonly description: string
		}
	} = {
	...devCommonArgs,
	...scriptConnectionArgs,
	endpoint: {
		type: 'string',
		description: 'Authenticated deployment endpoint. Omit to use the selected local Vite console.',
	},
} as const

export const scriptRunArgs: typeof hostTargetArgs &
	typeof executionArgs & {
		readonly file: {
			readonly type: 'positional'
			readonly required: true
			readonly description: string
		}
		readonly export: {
			readonly type: 'string'
			readonly default: 'default'
			readonly description: string
		}
		readonly input: { readonly type: 'string'; readonly description: string }
		readonly 'input-file': { readonly type: 'string'; readonly description: string }
	} = {
	...hostTargetArgs,
	...executionArgs,
	file: {
		type: 'positional',
		required: true,
		description:
			'TypeScript file relative to cwd; a local file must be inside the selected Vite root',
	},
	export: { type: 'string', default: 'default', description: 'Exported function to call' },
	input: { type: 'string', description: 'Explicit JSON input' },
	'input-file': { type: 'string', description: 'Read explicit JSON input from this file' },
} as const
export const scriptReceiptArgs: typeof scriptConnectionArgs & {
	readonly receipt: {
		readonly type: 'positional'
		readonly required: false
		readonly description: string
	}
	readonly 'receipt-file': {
		readonly type: 'string'
		readonly description: string
	}
} = {
	...scriptConnectionArgs,
	receipt: {
		type: 'positional',
		required: false,
		description: 'Complete receipt returned by run-script or control-hmr',
	},
	'receipt-file': {
		type: 'string',
		description: 'Read the original receipt from this file instead of the positional receipt',
	},
} as const
export const scriptRunDefinition: {
	readonly name: 'run-script'
	readonly description: string
	readonly args: typeof scriptRunArgs
} = {
	name: 'run-script',
	description: 'Execute on a local Vite console or upload to a trusted script endpoint',
	args: scriptRunArgs,
} as const
export const controlSyncArgs: typeof hostTargetArgs & {
	readonly 'package-name': { readonly type: 'string'; readonly description: string }
	readonly definition: { readonly type: 'string'; readonly description: string }
	readonly out: { readonly type: 'string'; readonly description: string }
} = {
	...hostTargetArgs,
	'package-name': {
		type: 'string',
		description: 'Synchronize only definitions from this exact npm package (including subpaths)',
	},
	definition: {
		type: 'string',
		description: 'Synchronize one canonical definition reference; excludes --package-name',
	},
	out: {
		type: 'string',
		description:
			'Contract directory. Defaults to .pluxel/control under the selected Vite root locally or cwd for --endpoint.',
	},
} as const
export const controlSyncDefinition: {
	readonly name: 'sync-control'
	readonly description: string
	readonly args: typeof controlSyncArgs
} = {
	name: 'sync-control',
	description: 'Synchronize Plugin and service contracts from a local console or deployed Host',
	args: controlSyncArgs,
} as const
export const scriptResultDefinition: {
	readonly name: 'get-script-result'
	readonly description: string
	readonly args: typeof scriptReceiptArgs
} = {
	name: 'get-script-result',
	description: 'Query the original script owner without resubmitting',
	args: scriptReceiptArgs,
} as const
export const scriptCancelDefinition: {
	readonly name: 'cancel-script'
	readonly description: string
	readonly args: typeof scriptReceiptArgs
} = {
	name: 'cancel-script',
	description: 'Request cooperative cancellation at the original script owner',
	args: scriptReceiptArgs,
} as const
export const devHmrDefinition: {
	readonly name: 'control-hmr'
	readonly description: string
	readonly args: typeof devCommonArgs &
		typeof executionArgs & {
			readonly action: {
				readonly type: 'positional'
				readonly required: true
				readonly description: string
			}
		}
} = {
	name: 'control-hmr',
	description: 'Control Host HMR batches without loading project code; return an operation receipt',
	args: {
		...devCommonArgs,
		...executionArgs,
		action: { type: 'positional', required: true, description: 'pause, apply or resume' },
	},
} as const

export const agentHostCommands: Map<string, SubCommandable> = new Map<string, SubCommandable>([
	[
		devHmrDefinition.name,
		lazy(
			() => (ctx) => import('./dev').then((module) => module.devHmrCommand.run!(ctx)),
			devHmrDefinition,
		),
	],
	[
		controlSyncDefinition.name,
		lazy(
			() => (ctx) => import('./control-sync').then((module) => module.controlSyncCommand.run!(ctx)),
			controlSyncDefinition,
		),
	],
	[
		scriptRunDefinition.name,
		lazy(
			() => (ctx) => import('./script').then((module) => module.scriptRunCommand.run!(ctx)),
			scriptRunDefinition,
		),
	],
	[
		scriptResultDefinition.name,
		lazy(
			() => (ctx) => import('./script').then((module) => module.scriptResultCommand.run!(ctx)),
			scriptResultDefinition,
		),
	],
	[
		scriptCancelDefinition.name,
		lazy(
			() => (ctx) => import('./script').then((module) => module.scriptCancelCommand.run!(ctx)),
			scriptCancelDefinition,
		),
	],
])
