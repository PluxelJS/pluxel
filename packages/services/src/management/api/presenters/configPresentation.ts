import {
	collectObjectEntries,
	extractFormFields,
	extractSchemaMeta,
	type ExtractFormFieldsOptions,
	type FieldNode,
	type FormSchema,
} from 'valibot-form'
import type { ConfigPresentationPlan } from '../../web/protocol'
import { parseConfigPresentationPlan } from '../../web/validation'

type ConfigPresentationSectionInput = Readonly<{
	path: readonly string[]
	fieldName: string
	schema: unknown
}>

/** Compile the original owner and Part declarations into their editable sections. */
export function compileConfigPresentationPlan(
	sections: readonly ConfigPresentationSectionInput[],
	options?: ExtractFormFieldsOptions,
): ConfigPresentationPlan {
	return parseConfigPresentationPlan({
		version: 3,
		sections: sections.map(({ path, fieldName, schema }) => {
			const meta =
				schema && typeof schema === 'object'
					? extractSchemaMeta(schema as FormSchema, options)
					: undefined
			return {
				path,
				fieldName,
				...(meta?.title !== undefined ? { title: meta.title } : {}),
				...(meta?.description !== undefined ? { description: meta.description } : {}),
				fields: projectConfigFields(schema, fieldName, options),
			}
		}),
	})
}

function projectConfigFields(
	schema: unknown,
	fieldName: string,
	options?: ExtractFormFieldsOptions,
): readonly FieldNode[] {
	if (!schema || typeof schema !== 'object' || !collectObjectEntries(schema as FormSchema)) {
		return [
			{
				name: fieldName,
				path: fieldName,
				depth: 0,
				meta: { label: fieldName, readOnly: true },
				required: false,
				nullable: false,
				kind: 'unsupported',
				readOnly: true,
				reason: 'Config schema does not expose a supported presentation structure',
			},
		]
	}
	return extractFormFields(schema as FormSchema, options)
}
