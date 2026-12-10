import * as fs from 'node:fs'
import { mkdir, open, stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { formatPluginNodeReference, parsePluginNodeReference } from '@pluxel/core'
import { InMemory, Passthrough } from '@pluxel/core/fs'
import { createCoreContextHost } from '@pluxel/core/host'
import { closeOwnerInvocations, requireVaultHost } from '@pluxel/core/internal'
import {
	generateVaultDeployKey,
	inspectVaultRelease,
	sealVault,
	type VaultListOptions,
	type VaultReleaseRecord,
	type VaultScope,
} from '@pluxel/core/vault'
import type { VaultCommand } from '../vault-manifest'

const MAX_PLAIN_BYTES = 16 * 1024 * 1024
const MAX_CIPHER_BYTES = 17 * 1024 * 1024
const IDENTITY_ENV = 'PLUXEL_VAULT_DEPLOY_IDENTITY'

type Args = Readonly<{
	'identity-file'?: string
	'external-identity-only'?: boolean
	mount?: string
	owner?: string
	namespace?: string
	key?: string
	file?: string
	stdin?: boolean
	records?: string
	scopes?: string
	recipient?: readonly string[]
	out?: string
}> &
	VaultListOptions

function required(value: string | undefined, label: string): string {
	if (!value) throw new TypeError(`${label} is required`)
	return value
}

async function readBytes(path: string, limit: number): Promise<Buffer> {
	const stream = path === '-' ? process.stdin : fs.createReadStream(resolve(path))
	const chunks: Buffer[] = []
	let size = 0
	try {
		for await (const chunk of stream) {
			const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
			chunks.push(bytes)
			size += bytes.length
			if (size > limit) throw new RangeError(`Vault input exceeds ${limit} bytes`)
		}
		return Buffer.concat(chunks, size)
	} finally {
		for (const bytes of chunks) bytes.fill(0)
	}
}

async function readJson(path: string): Promise<unknown> {
	const bytes = await readBytes(path, MAX_PLAIN_BYTES)
	try {
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
	} catch {
		throw new TypeError('Vault input must be valid UTF-8 JSON')
	} finally {
		bytes.fill(0)
	}
}

async function readIdentity(args: Args): Promise<string | undefined> {
	const file = args['identity-file']
	if (file === undefined) return process.env[IDENTITY_ENV]
	if (file === '-')
		throw new TypeError('Use an identity file or the Vault identity environment variable')
	const bytes = await readBytes(file, 16_384)
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
	} catch {
		throw new TypeError('Vault identity file must be UTF-8')
	} finally {
		bytes.fill(0)
	}
}

async function writeOutput(path: string, content: string | Uint8Array): Promise<void> {
	if (path === '-') {
		await new Promise<void>((done, reject) =>
			process.stdout.write(content, (error) => (error ? reject(error) : done())),
		)
		return
	}
	const file = await open(resolve(path), 'wx', 0o600)
	try {
		await file.writeFile(content)
		await file.sync()
	} finally {
		await file.close()
	}
}

function scope(ref: unknown, namespace: unknown): VaultScope {
	if (typeof ref !== 'string' || (namespace !== undefined && typeof namespace !== 'string'))
		throw new TypeError('Vault scope requires a canonical owner and optional namespace')
	const owner = parsePluginNodeReference(ref)
	if (formatPluginNodeReference(owner) !== ref) throw new TypeError('Vault owner must be canonical')
	return { owner, ...(typeof namespace === 'string' ? { namespace } : {}) }
}

function fields(input: unknown, allowed: readonly string[]): Record<string, unknown> {
	if (
		!input ||
		typeof input !== 'object' ||
		Array.isArray(input) ||
		Object.keys(input).some((key) => !allowed.includes(key))
	)
		throw new TypeError('Vault manifest entry contains unsupported fields')
	return input as Record<string, unknown>
}

async function sealManifest(path: string, recipients: readonly string[]): Promise<Uint8Array> {
	const data = await readJson(path)
	if (!Array.isArray(data)) throw new TypeError('Vault manifest must be an array')
	const records: VaultReleaseRecord[] = []
	let totalBlobBytes = 0
	try {
		for (const input of data) {
			const row = fields(input, ['owner', 'namespace', 'key', 'kind', 'revision', 'value', 'file'])
			const selected = scope(row.owner, row.namespace)
			if (typeof row.key !== 'string') throw new TypeError('Vault manifest entry requires a key')
			const entry = { ...selected, key: row.key }
			if (
				row.kind === 'blob' &&
				typeof row.file === 'string' &&
				!('value' in row || 'revision' in row)
			) {
				const file = resolve(path === '-' ? '.' : dirname(path), row.file)
				const bytes = await readBytes(file, MAX_PLAIN_BYTES - totalBlobBytes)
				records.push({ ...entry, kind: 'blob', bytes })
				totalBlobBytes += bytes.length
			} else if (typeof row.revision === 'number' && !('file' in row)) {
				if (row.kind === 'kv' && Object.hasOwn(row, 'value'))
					records.push({ ...entry, kind: 'kv', revision: row.revision, value: row.value })
				else if (row.kind === 'kv-delete' && !Object.hasOwn(row, 'value'))
					records.push({ ...entry, kind: 'kv-delete', revision: row.revision })
				else throw new TypeError('Invalid Vault KV manifest entry')
			} else throw new TypeError('Invalid Vault manifest entry')
		}
		return await sealVault(records, recipients)
	} finally {
		for (const record of records) if (record.kind === 'blob') record.bytes.fill(0)
	}
}

async function withVault<T>(
	args: Args,
	initialize: boolean,
	work: (vault: ReturnType<typeof requireVaultHost>) => Promise<T>,
): Promise<T> {
	const path = resolve(required(args.mount, '--mount'))
	const deployIdentity = await readIdentity(args)
	if (initialize) await mkdir(path, { recursive: true, mode: 0o700 })
	const directory = await stat(path)
	if (!directory.isDirectory()) throw new TypeError('--mount must be a Vault directory')
	const root = createCoreContextHost({
		vault: {
			backend: 'encrypted',
			durable: true,
			deployIdentity,
			...(args['external-identity-only'] ? { hostIdentity: false } : {}),
		},
		zenfs: {
			mounts: { '/': InMemory, '/services/vault': { backend: Passthrough, fs, prefix: path } },
			durableMounts: ['/services/vault'],
		},
	}).createRoot()
	try {
		const vault = requireVaultHost(root)
		if (!initialize) {
			const state = await vault.admin.describe()
			if (!state.present)
				throw new Error(state.lastError?.message ?? 'No encrypted Vault exists at --mount')
		}
		return await work(vault)
	} finally {
		await closeOwnerInvocations(root)
		await root.effects.dispose()
	}
}

function credentialInput(args: Args): string {
	if (Boolean(args.file) === Boolean(args.stdin))
		throw new TypeError('Select exactly one of --file or --stdin')
	return args.file ?? '-'
}

export async function runVaultCommand(
	action: VaultCommand,
	values: unknown,
	log: (message: string) => void,
): Promise<void> {
	const args = values as Args
	const print = (result: unknown) => log(JSON.stringify(result, null, 2))
	const recipients = args.recipient ?? []
	switch (action) {
		case 'keygen': {
			const path = required(args['identity-file'], '--identity-file')
			if (path === '-') throw new TypeError('Select a new private identity file')
			const key = await generateVaultDeployKey()
			await writeOutput(path, key.privateKey + '\n')
			print({ publicKey: key.publicKey, envName: key.envName, identityFile: resolve(path) })
			return
		}
		case 'seal': {
			const bytes = await sealManifest(required(args.records, '--records'), recipients)
			await writeOutput(required(args.out, '--out'), bytes)
			return
		}
		case 'inspect': {
			const identity = required(await readIdentity(args), 'Vault deploy identity')
			const records = await inspectVaultRelease(
				await readBytes(required(args.file, '--file'), MAX_CIPHER_BYTES),
				identity,
			)
			print(
				records.map((record) => {
					const { owner, namespace, key, kind } = record
					const reference = formatPluginNodeReference(owner)
					return 'revision' in record
						? { owner: reference, namespace, key, kind, revision: record.revision }
						: { owner: reference, namespace, key, kind }
				}),
			)
			return
		}
		case 'export-sealed': {
			const input = await readJson(required(args.scopes, '--scopes'))
			if (!Array.isArray(input)) throw new TypeError('Vault export scopes must be an array')
			const scopes = input.map((entry) => {
				const row = fields(entry, ['owner', 'namespace'])
				return scope(row.owner, row.namespace)
			})
			const bytes = await withVault(args, false, (vault) =>
				vault.admin.exportSealed(scopes, recipients),
			)
			await writeOutput(required(args.out, '--out'), bytes)
			return
		}
		case 'verify':
			print(await withVault(args, false, (vault) => vault.admin.verify()))
			return
		case 'compact':
			print(await withVault(args, false, (vault) => vault.admin.compact()))
			return
		case 'rotate-dek':
			print(await withVault(args, false, (vault) => vault.admin.rotateDataKey()))
			return
		case 'rotate-host-key':
			print(await withVault(args, false, (vault) => vault.admin.rotateHostKey()))
			return
		case 'set-recipients':
			print(await withVault(args, false, (vault) => vault.admin.setDeployRecipients(recipients)))
			return
	}

	const selected = scope(args.owner, args.namespace)
	const page = { prefix: args.prefix, after: args.after, limit: args.limit }
	const key = args.key
	switch (action) {
		case 'kv-list':
			print(await withVault(args, false, (vault) => vault.forScope(selected).kv().keys(page)))
			break
		case 'blob-list':
			print(await withVault(args, false, (vault) => vault.forScope(selected).blobs().list(page)))
			break
		case 'kv-get': {
			const { value, ...snapshot } = await withVault(args, false, (vault) =>
				vault.forScope(selected).kv().get(required(key, 'key')),
			)
			if (!args.out) print(snapshot)
			else if (!snapshot.exists) throw new Error('Vault credential was not found')
			else await writeOutput(args.out, JSON.stringify(value) + '\n')
			break
		}
		case 'blob-get': {
			const bytes = await withVault(args, false, (vault) =>
				vault.forScope(selected).blobs().open(required(key, 'key')).readBytes(),
			)
			if (!bytes) throw new Error('Vault blob was not found')
			try {
				await writeOutput(required(args.out, '--out'), bytes)
			} finally {
				bytes.fill(0)
			}
			break
		}
		case 'kv-set': {
			const change = {
				...selected,
				kind: 'kv',
				action: 'set',
				key: required(key, 'key'),
				value: await readJson(credentialInput(args)),
			} as const
			await withVault(args, true, (vault) => vault.admin.provision(change))
			break
		}
		case 'blob-put': {
			const name = required(key, 'key')
			const bytes = await readBytes(credentialInput(args), MAX_PLAIN_BYTES)
			try {
				await withVault(args, true, (vault) =>
					vault.admin.provision({ ...selected, key: name, kind: 'blob', action: 'set', bytes }),
				)
			} finally {
				bytes.fill(0)
			}
			break
		}
		case 'kv-delete':
		case 'blob-delete':
			await withVault(args, false, (vault) =>
				vault.admin.provision({
					...selected,
					key: required(key, 'key'),
					action: 'delete',
					kind: action === 'kv-delete' ? 'kv' : 'blob',
				}),
			)
			break
	}
}
