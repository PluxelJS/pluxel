import { define, lazy, type SubCommandable } from 'gunshi'

const identity = {
	'identity-file': {
		type: 'string',
		description: 'Age identity file (otherwise PLUXEL_VAULT_DEPLOY_IDENTITY)',
	},
} as const
const mount = {
	mount: {
		type: 'string',
		required: true,
		description: 'Offline Vault directory containing mount/ and optional identity.agekey',
	},
	'external-identity-only': {
		type: 'boolean',
		description: 'Use external age identities and skip local key creation',
	},
	...identity,
} as const
const owner = {
	owner: { type: 'string', required: true, description: 'Canonical Plugin node reference' },
	namespace: { type: 'string', description: 'Plugin-owned namespace' },
} as const
const key = { type: 'positional', required: true, description: 'Credential name' } as const
const output = { type: 'string', description: 'New output path (use - for stdout)' } as const
const out = { out: { ...output, required: true } } as const
const input = {
	file: { type: 'string', description: 'Read credential contents from this file' },
	stdin: { type: 'boolean', description: 'Read credential contents from stdin' },
} as const
const page = {
	prefix: { type: 'string', description: 'Match names beginning with this prefix' },
	after: { type: 'string', description: 'Continue after this exact name' },
	limit: { type: 'number', description: 'Number of names to return (1–1000)' },
} as const
const recipient = {
	type: 'string',
	required: true,
	multiple: true,
	description: 'Age recipient public key (repeatable)',
} as const

const leaves = {
	keygen: {
		description: 'Generate an age key and save its private identity to a new file',
		args: {
			'identity-file': {
				...identity['identity-file'],
				required: true,
				description: 'New private identity file',
			},
		},
	},
	seal: {
		description: 'Seal a JSON credential manifest for deployment',
		args: {
			records: {
				type: 'string',
				required: true,
				description: 'JSON record manifest or - for stdin',
			},
			recipient,
			...out,
		},
	},
	inspect: {
		description: 'Inspect metadata in a sealed release',
		args: {
			file: { type: 'string', required: true, description: 'Sealed age file' },
			...identity,
		},
	},
	'export-sealed': {
		description: 'Export selected scopes from an offline encrypted Vault',
		args: {
			...mount,
			scopes: {
				type: 'string',
				required: true,
				description: 'JSON array of node scopes or - for stdin',
			},
			recipient,
			...out,
		},
	},
	verify: {
		description: 'Verify the offline Vault envelope and all encrypted records',
		args: mount,
	},
	compact: { description: 'Remove deletion revisions from the offline Vault', args: mount },
	'rotate-dek': {
		description: 'Rotate the data key and re-encrypt the offline Vault',
		args: mount,
	},
	'rotate-host-key': {
		description: 'Rotate or recover the local host key on an offline Vault',
		args: mount,
	},
	'set-recipients': {
		description: 'Replace deploy recipients for the offline Vault',
		args: { ...mount, recipient },
	},
	'kv-get': {
		description: 'Read record metadata and optionally write the JSON value',
		args: { ...mount, ...owner, key, out: output },
	},
	'kv-set': {
		description: 'Write a JSON credential from a file or stdin',
		args: { ...mount, ...owner, key, ...input },
	},
	'kv-delete': { description: 'Delete a KV credential', args: { ...mount, ...owner, key } },
	'kv-list': {
		description: 'List present KV credential names',
		args: { ...mount, ...owner, ...page },
	},
	'blob-get': {
		description: 'Write a blob credential to the specified output',
		args: { ...mount, ...owner, key, ...out },
	},
	'blob-put': {
		description: 'Write a blob credential from a file or stdin',
		args: { ...mount, ...owner, key, ...input },
	},
	'blob-delete': { description: 'Delete a blob credential', args: { ...mount, ...owner, key } },
	'blob-list': { description: 'List blob credential names', args: { ...mount, ...owner, ...page } },
} as const

export type VaultCommand = keyof typeof leaves

function leaf(action: VaultCommand): SubCommandable {
	return lazy(
		() => (ctx) =>
			import('./commands/vault').then(({ runVaultCommand }) =>
				runVaultCommand(action, ctx.values, ctx.log),
			),
		{ ...leaves[action], name: action.replace(/^(kv|blob)-/, '') },
	)
}
function storageGroup(kind: 'kv' | 'blob', writes: 'set' | 'put') {
	const actions = [
		['get', leaf(`${kind}-get`)],
		['delete', leaf(`${kind}-delete`)],
		['list', leaf(`${kind}-list`)],
		[writes, leaf(writes === 'set' ? 'kv-set' : 'blob-put')],
	] as const
	return define({
		name: kind,
		description: kind === 'kv' ? 'Manage JSON credentials' : 'Manage binary credentials',
		subCommands: new Map<string, SubCommandable>(actions),
	})
}

const maintenance = [
	'keygen',
	'seal',
	'inspect',
	'export-sealed',
	'verify',
	'compact',
	'rotate-dek',
	'rotate-host-key',
	'set-recipients',
] as const

export const vaultCommandDefinition = {
	name: 'vault',
	description: 'Manage age releases and offline Vault credentials',
	subCommands: new Map<string, SubCommandable>([
		...maintenance.map((name) => [name, leaf(name)] as const),
		['kv', storageGroup('kv', 'set')],
		['blob', storageGroup('blob', 'put')],
	]),
} as const
