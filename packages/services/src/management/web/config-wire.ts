import { encodeConfigRecord, decodeConfigRecord } from '@pluxel/core/internal/config-values'
import type { ConfigResult } from './protocol'
import { parseConfigResult } from './management-validation'
import { validateRuntimePortableData } from './validation'

export async function encodeConfigResult(result: ConfigResult): Promise<ConfigResult> {
	const fields: Record<string, unknown> = { ...result }
	for (const key of ['config', 'managedInput', 'effectiveInput']) {
		if (fields[key] != null)
			fields[key] = await encodeConfigRecord(fields[key] as Record<string, unknown>)
	}
	return parseConfigResult(fields)
}

export function decodeConfigResult(input: unknown): ConfigResult {
	const result = parseConfigResult(input)
	const fields: Record<string, unknown> = { ...result }
	for (const key of ['config', 'managedInput', 'effectiveInput']) {
		if (fields[key] != null)
			fields[key] = decodeConfigRecord(fields[key] as Record<string, unknown>)
	}
	return Object.freeze(fields) as ConfigResult
}

export function readConfigMutation(input: unknown): Readonly<Record<string, unknown>> | undefined {
	try {
		validateRuntimePortableData(input, 'management config mutation', true)
		return decodeConfigRecord(input as Record<string, unknown>)
	} catch {
		return undefined
	}
}
