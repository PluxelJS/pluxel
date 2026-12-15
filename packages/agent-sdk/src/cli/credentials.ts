import { ScriptExecutionError } from '@pluxel/host/internal/agent/runtime'
import type { HostCredentials } from '../client'
import { readBoundedFile } from './input'
export async function readScriptCredentials(file?: string): Promise<HostCredentials> {
	if (!file) return {}
	let bytes
	try {
		bytes = await readBoundedFile(file, 16 * 1024)
	} catch {
		throw new ScriptExecutionError(
			'invalid_credentials',
			'Credential file must be a readable regular file of at most 16 KiB',
		)
	}
	let value: unknown
	try {
		value = JSON.parse(bytes.toString('utf8'))
	} catch {
		throw new ScriptExecutionError('invalid_credentials', 'Credential file must contain valid JSON')
	}
	if (!value || typeof value !== 'object' || Array.isArray(value))
		throw new ScriptExecutionError(
			'invalid_credentials',
			'Credential file must be an object with password, code or cookie',
		)
	const entries = Object.entries(value)
	if (
		entries.some(
			([key, item]) =>
				!['password', 'code', 'cookie'].includes(key) ||
				typeof item !== 'string' ||
				!item ||
				item.length > 4096,
		)
	)
		throw new ScriptExecutionError(
			'invalid_credentials',
			'Credential file contains an unknown field or invalid credential',
		)
	return value as HostCredentials
}
