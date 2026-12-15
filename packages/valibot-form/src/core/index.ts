import type { IntersectSchema, ObjectSchema, StrictObjectSchema } from 'valibot'

export type { ExtractFormFieldsOptions, LocalizedText } from './localizedText'
export {
	FORM_META_TYPES,
	arrayMeta,
	formMeta,
	numberMeta,
	objectMeta,
	picklistMeta,
	recordMeta,
	stringMeta,
	unionMeta,
	type ArrayMeta,
	type BadgeMeta,
	type FieldLayout,
	type FormMeta,
	type FormMetadataAction,
	type FormMetaType,
	type FormMetaValueMap,
	type FormPresentationMetadataAction,
	type NumberMeta,
	type ObjectMeta,
	type PicklistEntryMeta,
	type PicklistMeta,
	type RecordColumnMeta,
	type RecordMeta,
	type SectionMeta,
	type StringMeta,
	type UnionMeta,
} from './meta'
export { readFormMeta, type FormSchema } from './schema'
export { extractSchemaMeta, type StandardSchemaMetadata } from './schemaMetadata'
export {
	extractField,
	extractFormFields,
	fieldContains,
	type ArrayFieldNode,
	type BooleanFieldNode,
	type DiscriminatorValue,
	type ExtractFieldOptions,
	type FieldKind,
	type FieldMeta,
	type FieldNode,
	type FieldNodeBase,
	type NormalizedSectionMeta,
	type NumberFieldNode,
	type ObjectFieldNode,
	type PicklistFieldNode,
	type RecordFieldNode,
	type SecretFieldNode,
	type StringFieldNode,
	type UnionBranch,
	type UnionBranchField,
	type UnionFieldNode,
	type UnsupportedFieldNode,
} from './fields'
export { matchingUnionBranches, unionBranchLiteral } from './fieldInput'
export { parseFormFields } from './fieldData'
export {
	projectRawInput,
	type RawInputChoice,
	type RawInputKind,
	type RawInputProjection,
	type RawInputProjectionFailure,
	type RawInputProjectionFailureKind,
	type RawInputProjectionResult,
	type RawInputRange,
	type RawInputTransport,
} from './rawInput'
export { collectObjectEntries, type FormObjectEntry } from './utils/objectEntries'

export type FormObjectSchema =
	| ObjectSchema<any, any>
	| StrictObjectSchema<any, any>
	| (IntersectSchema<any, any> & { readonly options: readonly FormObjectSchema[] })
