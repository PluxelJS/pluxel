import type {
	BaseIssue,
	BaseSchema,
	BaseSchemaAsync,
	PipeItem,
	PipeItemAsync,
	SchemaWithPipe,
	SchemaWithPipeAsync,
} from 'valibot'
import {
	FORM_META_TYPES,
	type FormMetaType,
	type FormMetaValueMap,
	type FormMetadataAction,
} from './meta'
import { FORM_METADATA_KEY } from './schemaMetadata'

type TypedFormMetadataAction = FormMetadataAction<Exclude<FormMetaType, 'form'>, unknown>

export type FormSchema =
	| BaseSchema<unknown, unknown, BaseIssue<unknown>>
	| BaseSchemaAsync<unknown, unknown, BaseIssue<unknown>>
	| SchemaWithPipe<
			readonly [
				BaseSchema<unknown, unknown, BaseIssue<unknown>>,
				...(PipeItem<any, unknown, BaseIssue<unknown>> | TypedFormMetadataAction)[],
			]
	  >
	| SchemaWithPipeAsync<
			readonly [
				(
					| BaseSchema<unknown, unknown, BaseIssue<unknown>>
					| BaseSchemaAsync<unknown, unknown, BaseIssue<unknown>>
				),
				...(
					| PipeItem<any, unknown, BaseIssue<unknown>>
					| PipeItemAsync<any, unknown, BaseIssue<unknown>>
					| TypedFormMetadataAction
				)[],
			]
	  >

export function readFormMeta<T extends FormMetaType>(
	schema: FormSchema,
	type: T,
): FormMetaValueMap[T] | undefined {
	return readFormMetaRecursive(schema, type, new Set())
}

function readFormMetaRecursive<T extends FormMetaType>(
	schema: FormSchema,
	type: T,
	seen: Set<FormSchema>,
): FormMetaValueMap[T] | undefined {
	if (seen.has(schema)) return undefined
	seen.add(schema)
	const nestedSchemas: FormSchema[] = []
	if ('pipe' in schema) {
		for (let index = schema.pipe.length - 1; index >= 0; index--) {
			const item = schema.pipe[index] as unknown as {
				kind: string
				type?: unknown
				metadata?: unknown
			}
			if (item.kind === 'schema' && item !== schema) {
				nestedSchemas.push(item as unknown as FormSchema)
			} else if (
				item.kind === 'metadata' &&
				type === FORM_META_TYPES.FORM &&
				item.type === 'metadata' &&
				item.metadata &&
				typeof item.metadata === 'object' &&
				FORM_METADATA_KEY in item.metadata
			) {
				const standard = item.metadata as Record<string, unknown>
				return readStandardFormMeta(standard) as FormMetaValueMap[T]
			} else if (item.kind === 'metadata' && item.type === type && 'metadata' in item) {
				return (item as { metadata: FormMetaValueMap[T] }).metadata
			}
		}
	}
	for (const nestedSchema of nestedSchemas) {
		const result = readFormMetaRecursive(nestedSchema, type, seen)
		if (result !== undefined) {
			return result
		}
	}
	const wrapped = (schema as FormSchema & { wrapped?: FormSchema }).wrapped
	if (wrapped) return readFormMetaRecursive(wrapped, type, seen)
	return undefined
}

function readStandardFormMeta(standard: Record<string, unknown>): unknown {
	const presentation = standard[FORM_METADATA_KEY]
	if (
		!presentation ||
		typeof presentation !== 'object' ||
		Array.isArray(presentation) ||
		(Object.getPrototypeOf(presentation) !== Object.prototype &&
			Object.getPrototypeOf(presentation) !== null)
	) {
		return presentation
	}
	const descriptors = Object.getOwnPropertyDescriptors(presentation)
	for (const key of ['title', 'description']) {
		const descriptor = Object.getOwnPropertyDescriptor(standard, key)
		if (descriptor) descriptors[key] = descriptor
	}
	return Object.defineProperties({}, descriptors)
}
