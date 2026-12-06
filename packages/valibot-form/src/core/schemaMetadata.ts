import { resolveLocalizedText, type ExtractFormFieldsOptions } from './localizedText'
import type { Schema } from './schema'

export const FORM_METADATA_KEY = 'valibot-form' as const

export type StandardSchemaMetadata = Readonly<{
	title?: string
	description?: string
}>

/** Read Valibot's standard presentation metadata without executing the schema. */
export function readStandardSchemaMetadata(
	schema: Schema,
	locale?: string,
): StandardSchemaMetadata {
	const metadata: { title?: string; description?: string } = {}
	collectStandardSchemaMetadata(schema, metadata, new Set(), locale)
	return metadata
}

/** Extract resolved root schema title and description for presentation headers or section labels. */
export function extractSchemaMeta(
	schema: Schema,
	options?: ExtractFormFieldsOptions,
): StandardSchemaMetadata {
	return readStandardSchemaMetadata(schema, options?.locale)
}

function collectStandardSchemaMetadata(
	schema: Schema,
	metadata: { title?: string; description?: string },
	seen: Set<Schema>,
	locale?: string,
): void {
	if (seen.has(schema) || (metadata.title !== undefined && metadata.description !== undefined)) {
		return
	}
	seen.add(schema)
	const value = schema as Schema & {
		readonly pipe?: readonly unknown[]
		readonly wrapped?: Schema
	}
	const nestedSchemas: Schema[] = []
	if (value.pipe) {
		for (let index = value.pipe.length - 1; index >= 0; index--) {
			const item = value.pipe[index]
			if (!item || typeof item !== 'object') continue
			const action = item as {
				kind?: unknown
				type?: unknown
				title?: unknown
				description?: unknown
				metadata?: unknown
			}
			if (action.kind === 'schema') {
				if (item !== schema) nestedSchemas.push(item as Schema)
				continue
			}
			if (action.kind !== 'metadata') continue
			if (
				metadata.title === undefined &&
				((action.type === 'title' && action.title !== undefined) || action.type === 'metadata')
			) {
				const rawTitle =
					action.type === 'title'
						? action.title
						: (action.metadata as { title?: unknown } | null)?.title
				if (rawTitle !== undefined) {
					const resolved = tryResolve(rawTitle, locale)
					if (resolved !== undefined) metadata.title = resolved
				}
			}
			if (
				metadata.description === undefined &&
				((action.type === 'description' && action.description !== undefined) ||
					action.type === 'metadata')
			) {
				const rawDescription =
					action.type === 'description'
						? action.description
						: (action.metadata as { description?: unknown } | null)?.description
				if (rawDescription !== undefined) {
					const resolved = tryResolve(rawDescription, locale)
					if (resolved !== undefined) metadata.description = resolved
				}
			}
		}
	}
	for (const nested of nestedSchemas) {
		collectStandardSchemaMetadata(nested, metadata, seen, locale)
	}
	if (value.wrapped) collectStandardSchemaMetadata(value.wrapped, metadata, seen, locale)
}

function tryResolve(value: unknown, locale?: string): string | undefined {
	try {
		return resolveLocalizedText(value, locale)
	} catch {
		return undefined
	}
}
