import { Divider, Stack, Text } from '@mantine/core'
import { useElementSize, useMediaQuery } from '@mantine/hooks'
import React, { memo, Suspense, useCallback, useEffect, useMemo } from 'react'
import { getDefaults, type InferInput } from 'valibot'
import type { FormObjectSchema } from '../../core'
import type { FieldNode } from '../../core/fields'
import { DEFAULT_SECTION_ID } from '../../core/constants'
import { isDevelopmentEnvironment } from '../../core/utils/environment'
import {
	planFieldSections,
	planSchemaFields,
	type AutoFormSectionPlan,
} from './internal/fieldPlanner'
import {
	AutoFormCtx,
	FormResetVersion,
	useAutoFormContext,
	useAppForm,
	type AutoFormOptions,
} from './internal/formContext'
import { alignToCss, resolveFieldSpan } from './internal/layout'
import { BoundField } from './internal/BoundField'
import { FieldRenderer } from './internal/FieldRenderer'
import { FieldRendererProvider } from './internal/fieldRendererContext'
import {
	FormLocaleProvider,
	resolveAutoFormTexts,
	type AutoFormTextsOverrides,
} from './internal/formTexts'
import { SecretFields, type SecretFieldOptions } from './internal/secretDraft'
import type { ScalarRenderers } from './renders/types'

export {
	useAutoFormContext,
	type AutoFormContext,
	type AutoFormOptions,
} from './internal/formContext'

type AutoFormSharedProps = {
	/** 你自由摆放内容：标题/按钮/字段/调试等 */
	children: React.ReactNode
	/** 外部决定何时重置表单（比如 schema 切换） */
	resetKey?: string | number
	/** 传入 form 标签的自定义属性 */
	formProps?: Omit<React.ComponentPropsWithoutRef<'form'>, 'onSubmit'>
	/** Replace scalar controls within this form, including scalar rows. */
	renderers?: ScalarRenderers
	secretFields?: SecretFieldOptions
	/** BCP-47 locale tag for built-in UI chrome and schema metadata (defaults to `'zh-CN'`). */
	locale?: string
	/** Optional partial overrides for built-in UI strings. */
	texts?: AutoFormTextsOverrides
}

export type AutoFormSchemaProps<S extends FormObjectSchema> = AutoFormSharedProps & {
	schema: S
	fields?: never
	/** Draft input options, not parsed schema output. Memoize when declared inline. */
	formOptions?: Parameters<typeof useAppForm<InferInput<S>>>[1]
}

export type AutoFormPlanProps<TValues extends Record<string, unknown>> = AutoFormSharedProps & {
	schema?: never
	/** Browser-safe renderer plan; plan mode never claims schema-derived output inference. */
	fields: readonly FieldNode[]
	formOptions: AutoFormOptions<TValues> & { defaultValues: TValues }
}

export type AutoFormProps<
	S extends FormObjectSchema,
	TValues extends Record<string, unknown> = InferInput<S> & Record<string, unknown>,
> = AutoFormSchemaProps<S> | AutoFormPlanProps<TValues>

type AutoFormComponent = {
	<S extends FormObjectSchema>(props: AutoFormSchemaProps<S>): React.ReactElement
	<TValues extends Record<string, unknown>>(props: AutoFormPlanProps<TValues>): React.ReactElement
	Fields: React.FC<AutoFormFieldsProps>
	Actions: React.FC<AutoFormActionsProps>
	DebugPanel: React.FC<AutoFormDebugPanelProps>
	displayName?: string
}

function AutoFormImpl<S extends FormObjectSchema>(props: AutoFormSchemaProps<S>): React.ReactElement
function AutoFormImpl<TValues extends Record<string, unknown>>(
	props: AutoFormPlanProps<TValues>,
): React.ReactElement
function AutoFormImpl<
	S extends FormObjectSchema,
	TValues extends Record<string, unknown> = InferInput<S> & Record<string, unknown>,
>({
	schema,
	fields,
	formOptions,
	children,
	resetKey,
	formProps,
	renderers,
	secretFields,
	locale,
	texts,
}: AutoFormProps<S, TValues>) {
	const defaultValues = useMemo(
		() =>
			(formOptions?.defaultValues ?? (schema === undefined ? {} : getDefaults(schema))) as Record<
				string,
				unknown
			>,
		[schema, formOptions?.defaultValues],
	)
	const { form, resetVersion, baseline } = useAppForm<Record<string, unknown>>(
		defaultValues,
		formOptions as AutoFormOptions<Record<string, unknown>>,
	)
	const submit = useCallback(() => form.handleSubmit(), [form])
	const reset = useCallback((values?: Record<string, unknown>): void => form.reset(values), [form])

	const fieldPlan = useMemo(() => {
		if (fields) return planFieldSections(fields)
		if (schema) return planSchemaFields(schema, locale)
		throw new Error('AutoForm requires either schema or fields')
	}, [fields, locale, schema])

	const localeContext = useMemo(
		() => ({
			locale,
			texts: resolveAutoFormTexts(locale, texts),
		}),
		[locale, texts],
	)

	const ctx = useMemo<ReturnType<typeof useAutoFormContext>>(
		() => ({
			form,
			sections: fieldPlan.sections,
			hiddenFields: fieldPlan.hiddenFields,
			defaultValues: baseline,
			submit,
			reset,
		}),
		[form, fieldPlan, baseline, submit, reset],
	)

	useEffect(() => {
		if (resetKey === undefined) return
		form.reset(defaultValues)
	}, [form, resetKey, defaultValues])

	const onSubmit = useCallback(
		(e: React.FormEvent) => {
			e.preventDefault()
			void form.handleSubmit()
		},
		[form],
	)

	// 用 <form> 包住所有插槽（标题/按钮/字段），确保是同一个实例
	return (
		<form {...formProps} onSubmit={onSubmit}>
			<AutoFormCtx.Provider value={ctx}>
				<FormResetVersion.Provider value={resetVersion}>
					<FieldRendererProvider
						value={renderBoundField}
						renderValue={renderFieldValue}
						renderers={renderers}
					>
						<FormLocaleProvider value={localeContext}>
							<SecretFields.Provider value={secretFields}>{children}</SecretFields.Provider>
						</FormLocaleProvider>
					</FieldRendererProvider>
				</FormResetVersion.Provider>
			</AutoFormCtx.Provider>
		</form>
	)
}

/* ───────── 子组件：字段渲染（字段级订阅，低重渲染） ───────── */
export interface AutoFormFieldsProps {
	sectionSpacing?: number | string
	/** 给每个 section 生成 DOM id，方便外部导航 */
	sectionIdPrefix?: string
	/** 给字段容器生成 DOM id，支持 TOC 滚动定位 */
	fieldIdPrefix?: string
}

const FieldsImpl = (props?: AutoFormFieldsProps) => {
	const { sectionSpacing = 'xl', sectionIdPrefix, fieldIdPrefix } = props ?? {}
	const { sections } = useAutoFormContext()

	return (
		<>
			<Stack gap={sectionSpacing}>
				{sections.map((section) => (
					<SectionBlock
						key={section.id}
						section={section}
						sectionIdPrefix={sectionIdPrefix}
						fieldIdPrefix={fieldIdPrefix}
					/>
				))}
			</Stack>
		</>
	)
}

function toDomSlug(value: string) {
	return (
		value
			.toLowerCase()
			.replaceAll(/[^a-z0-9_-]+/gi, '-')
			.replaceAll(/^-+|-+$/g, '') || 'section'
	)
}

function SectionBlock({
	section,
	sectionIdPrefix,
	fieldIdPrefix,
}: {
	section: AutoFormSectionPlan
	sectionIdPrefix?: string
	fieldIdPrefix?: string
}) {
	const { ref, width } = useElementSize()
	const isNarrowViewport = useMediaQuery('(max-width: 1500px)')
	const baseColumns = Math.max(1, section.columns ?? 1)
	const responsiveColumns = useMemo(() => {
		const minColWidth = 720 // px, 更早切换为较少列，提升窄屏可读性
		if (!width) return isNarrowViewport ? 1 : baseColumns
		const fit = Math.max(1, Math.floor(width / minColWidth))
		const computed = Math.min(baseColumns, fit || 1)
		return isNarrowViewport ? Math.min(computed, 1) : computed
	}, [width, baseColumns, isNarrowViewport])
	const showHeader = Boolean(section.title || section.description)
	const domId =
		section.id === DEFAULT_SECTION_ID
			? undefined
			: sectionIdPrefix
				? `${sectionIdPrefix}${toDomSlug(section.id)}`
				: undefined
	const isAnchorVisible = Boolean(domId)

	return (
		<Stack
			gap="sm"
			id={domId}
			data-section-id={section.id}
			{...(isAnchorVisible && {
				'data-config-anchor': true,
				'data-config-anchor-depth': 1,
				'data-config-anchor-label': section.title ?? section.id,
			})}
			style={{ scrollMarginTop: '72px' }}
		>
			{showHeader ? (
				<Stack gap={4}>
					{section.title ? <Text fw={600}>{section.title}</Text> : null}
					{section.description ? (
						<Text size="sm" c="dimmed">
							{section.description}
						</Text>
					) : null}
					<Divider />
				</Stack>
			) : null}
			<div
				ref={ref}
				style={{
					display: 'grid',
					gridTemplateColumns: `repeat(${responsiveColumns}, minmax(0, 1fr))`,
					gap: 'var(--mantine-spacing-lg)',
				}}
			>
				{section.fields.map(({ name, node }) => {
					const span = resolveFieldSpan(responsiveColumns, node.meta.layout, node.kind)
					const fieldDomId = fieldIdPrefix ? `${fieldIdPrefix}${toDomSlug(name)}` : undefined
					return (
						<div
							key={name}
							style={{
								gridColumn: `span ${Math.min(span, responsiveColumns)}`,
								alignSelf: alignToCss(node.meta.layout?.align),
								scrollMarginTop: '72px',
							}}
							id={fieldDomId}
							data-config-anchor
							data-config-anchor-depth={2}
							data-config-anchor-label={node.meta.label ?? name}
							data-config-anchor-field-id={fieldDomId}
						>
							<BoundField node={node} path={[name]} />
						</div>
					)
				})}
			</div>
		</Stack>
	)
}

const AutoFormFields: React.FC<AutoFormFieldsProps> = memo(FieldsImpl)

/* ───────── 子组件：动作（render-props，完全自定义外观/位置） ───────── */
export interface AutoFormActionsRenderProps {
	/** Waits for onSubmit; the caller owns rejection handling. */
	submit: () => Promise<void>
	reset: (values?: Record<string, any>) => void
	/** Update the supplied TanStack field paths without replacing unrelated values. */
	setValues: (values: Record<string, any>) => void
	dirty: boolean
	canSubmit: boolean
	submitting: boolean
}
export interface AutoFormActionsProps {
	children: (p: AutoFormActionsRenderProps) => React.ReactNode
}
function ActionsImpl({ children }: AutoFormActionsProps) {
	const { form, submit, reset } = useAutoFormContext<any>()
	const setValues = useCallback(
		(values: Record<string, any>) => {
			for (const [key, value] of Object.entries(values)) {
				form.setFieldValue(key, value)
			}
		},
		[form],
	)
	return (
		<form.Subscribe
			selector={(s) => ({
				dirty: s.isDirty,
				canSubmit: s.canSubmit,
				submitting: s.isSubmitting,
			})}
		>
			{({ dirty, canSubmit, submitting }) =>
				children({ submit, reset, setValues, dirty, canSubmit, submitting })
			}
		</form.Subscribe>
	)
}
const AutoFormActions: React.FC<AutoFormActionsProps> = ActionsImpl

/* ───────── 子组件：调试（懒加载 + 类型稳） ───────── */
const DebugValues = React.lazy(() =>
	import('./debug/DebugValues').then((m) => ({ default: m.DebugValues })),
)
function DebugPanelImpl() {
	const { form } = useAutoFormContext<any>()
	if (!isDevelopmentEnvironment()) return null
	return (
		<form.Subscribe
			selector={(s) => ({
				values: s.values,
				errorMap: s.errorMap,
				errors: s.errors,
			})}
		>
			{({ values, errorMap, errors }) => (
				<Suspense fallback={null}>
					<DebugValues formValues={{ values, errorMap, errors }} />
				</Suspense>
			)}
		</form.Subscribe>
	)
}

export interface AutoFormDebugPanelProps {}
const AutoFormDebugPanel: React.FC<AutoFormDebugPanelProps> = DebugPanelImpl

export const AutoForm: AutoFormComponent = Object.assign(AutoFormImpl, {
	Fields: AutoFormFields,
	Actions: AutoFormActions,
	DebugPanel: AutoFormDebugPanel,
})
if (isDevelopmentEnvironment()) {
	AutoForm.Fields.displayName = 'AutoForm.Fields'
	AutoForm.Actions.displayName = 'AutoForm.Actions'
	AutoForm.DebugPanel.displayName = 'AutoForm.DebugPanel'
	AutoForm.displayName = 'AutoForm'
}

function renderBoundField(props: React.ComponentProps<typeof BoundField>) {
	return <BoundField {...props} />
}
function renderFieldValue(props: React.ComponentProps<typeof FieldRenderer>) {
	return <FieldRenderer {...props} />
}
