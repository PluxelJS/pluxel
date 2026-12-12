import type { StandardSchemaV1 } from '@standard-schema/spec'
import { safeParseStandardSchema } from './standardSchema'
import type { ConfigIssue, ConfigValidationErrors } from './types'
import { immutableConfigRecord, prepareConfigValue, exposeConfigRecord } from './immutable'

type ConfigRecord = Record<string, unknown>

const EMPTY_OBJECT_DEFAULT = Object.freeze({})
const defaultsCache = new WeakMap<StandardSchemaV1, Map<unknown, Promise<ConfigRecord>>>()

function normalizeMissingObjectDefault(value: unknown): unknown {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return value
	const proto = Object.getPrototypeOf(value)
	if (proto !== Object.prototype && proto !== null) return value
	return Object.keys(value as ConfigRecord).length === 0 ? EMPTY_OBJECT_DEFAULT : value
}

function objectOutput(value: unknown, label: string): ConfigRecord {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError(`[pluxel/core] ${label} must produce an object`)
	}
	return immutableConfigRecord(value as ConfigRecord) as ConfigRecord
}

export function groupConfigIssues(issues: readonly ConfigIssue[]): ConfigValidationErrors {
	const fields: Record<string, ConfigIssue[]> = Object.create(null)
	for (const issue of issues) {
		const key = issue.path.length > 0 ? String(issue.path[0]) : '_root'
		;(fields[key] ??= []).push(issue)
	}
	return { _root: fields }
}

/** Resolve defaults from the Plugin's one complete object schema. */
export async function collectConfigDefaults(
	schema: StandardSchemaV1,
	options: { missingObjectDefault?: unknown } = {},
): Promise<ConfigRecord> {
	const missingObjectDefault = normalizeMissingObjectDefault(options.missingObjectDefault)
	let byDefault = defaultsCache.get(schema)
	if (!byDefault) {
		byDefault = new Map()
		defaultsCache.set(schema, byDefault)
	}
	const cached = byDefault.get(missingObjectDefault)
	if (cached) return exposeConfigRecord(await cached)

	const compute = (async () => {
		const result = await safeParseStandardSchema(schema, missingObjectDefault)
		if (result.success) return objectOutput(result.output, 'Plugin config schema')
		return {}
	})()
	byDefault.set(missingObjectDefault, compute)
	try {
		return exposeConfigRecord(await compute)
	} catch (error) {
		byDefault.delete(missingObjectDefault)
		throw error
	}
}

/** Validate a complete Plugin config record with its one object schema. */
export async function validateConfigRecord(
	schema: StandardSchemaV1,
	input: Readonly<ConfigRecord>,
): Promise<{ ok: true; output: ConfigRecord } | { ok: false; errors: ConfigValidationErrors }> {
	const result = await safeParseStandardSchema(schema, immutableConfigRecord(input))
	if (result.success === false) return { ok: false, errors: groupConfigIssues(result.issues) }
	try {
		const output = objectOutput(result.output, 'Plugin config schema')
		await prepareConfigValue(output)
		return { ok: true, output }
	} catch (error) {
		if (!(error instanceof TypeError)) throw error
		return { ok: false, errors: groupConfigIssues([{ path: [], message: error.message }]) }
	}
}
