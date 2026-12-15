import {
	MAX_DOCUMENT_BYTES,
	encodeConfigRecord,
	decodeConfigRecord,
} from '@pluxel/core/internal/config-values'
import type { ConfigResult } from './protocol'
import { parseConfigResult } from './management-validation'
import { validateConfigPortableData } from './validation'
import { RUNTIME_SESSION_RPC_PAYLOAD_BUDGET_BYTES } from './session/limits'
import {
	ManagementPayloadLimitError,
	readManagementBytes,
	streamManagementBytes,
} from './session/transfer'

// Tagged JSON can be larger than its deployment YAML. A result carries three independent
// snapshots (normalized, saved, and effective) plus status metadata.
export const CONFIG_WIRE_RECORD_BYTES: number = MAX_DOCUMENT_BYTES * 2
const CONFIG_WIRE_RESULT_BYTES =
	CONFIG_WIRE_RECORD_BYTES * 3 + RUNTIME_SESSION_RPC_PAYLOAD_BUDGET_BYTES

type ConfigValues = Readonly<Record<string, unknown>>
export type ConfigWireInput = ConfigValues | ReadableStream<Uint8Array>
export type ConfigWireResult = ConfigResult | ReadableStream<Uint8Array>

export async function encodeConfigResult(result: ConfigResult): Promise<ConfigWireResult> {
	const fields: Record<string, unknown> = { ...result }
	for (const key of ['config', 'managedInput', 'effectiveInput']) {
		if (fields[key] != null) fields[key] = await encodeConfigRecord(fields[key] as ConfigValues)
	}
	return boundedConfigPayload(parseConfigResult(fields), CONFIG_WIRE_RESULT_BYTES, 'Config result')
}

export async function decodeConfigResult(input: unknown): Promise<ConfigResult> {
	const result = parseConfigResult(
		await readConfigPayload(input, CONFIG_WIRE_RESULT_BYTES, 'Config result'),
	)
	const fields: Record<string, unknown> = { ...result }
	for (const key of ['config', 'managedInput', 'effectiveInput']) {
		if (fields[key] != null) fields[key] = decodeConfigRecord(fields[key] as ConfigValues)
	}
	return Object.freeze(fields) as ConfigResult
}

export async function encodeConfigMutation(input: ConfigValues): Promise<ConfigWireInput> {
	return boundedConfigPayload(
		await encodeConfigRecord(input),
		CONFIG_WIRE_RECORD_BYTES,
		'Config input',
	)
}

export async function readConfigMutation(
	input: unknown,
	signal?: AbortSignal,
): Promise<ConfigValues | undefined> {
	try {
		const record = await readConfigPayload(input, CONFIG_WIRE_RECORD_BYTES, 'Config input', signal)
		validateConfigPortableData(record, 'config input')
		return decodeConfigRecord(record as ConfigValues)
	} catch (error) {
		if (error instanceof ManagementPayloadLimitError || signal?.aborted) throw error
		return undefined
	}
}

function boundedConfigPayload<T>(
	value: T,
	limit: number,
	label: string,
): T | ReadableStream<Uint8Array> {
	const json = JSON.stringify(value)
	if (json.length > limit) throw new ManagementPayloadLimitError(label, limit)
	const canInline =
		json.length <= RUNTIME_SESSION_RPC_PAYLOAD_BUDGET_BYTES && fitsInlineDepth(value, 96)
	if (canInline && json.length * 3 <= RUNTIME_SESSION_RPC_PAYLOAD_BUDGET_BYTES) return value
	const bytes = new TextEncoder().encode(json)
	if (bytes.byteLength > limit) throw new ManagementPayloadLimitError(label, limit)
	if (canInline && bytes.byteLength <= RUNTIME_SESSION_RPC_PAYLOAD_BUDGET_BYTES) return value
	return streamManagementBytes(bytes)
}

function fitsInlineDepth(value: unknown, remaining: number): boolean {
	if (!value || typeof value !== 'object') return true
	return (
		remaining > 0 && Object.values(value).every((child) => fitsInlineDepth(child, remaining - 1))
	)
}

async function readConfigPayload(
	input: unknown,
	limit: number,
	label: string,
	signal?: AbortSignal,
): Promise<unknown> {
	if (!(input instanceof ReadableStream)) return input
	const bytes = await readManagementBytes(input, limit, label, signal)
	return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
}
