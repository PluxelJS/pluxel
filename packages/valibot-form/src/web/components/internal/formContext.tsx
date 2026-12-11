import type { AutoFormPlannedField, AutoFormSectionPlan } from './fieldPlanner'
import { DEFAULT_TEXTS } from '../../../core/constants'
import {
	useForm,
	type AnyFormApi,
	type FormOptions,
	type FormValidateOrFn,
	type FormAsyncValidateOrFn,
	type ReactFormExtendedApi,
} from '@tanstack/react-form'
import { createContext, useContext, useMemo, useRef, useState, type Context } from 'react'

/** Native TanStack options over unparsed draft values; validators do not transform submission. */
export type AutoFormOptions<TValues> = FormOptions<
	TValues,
	undefined | FormValidateOrFn<TValues>,
	undefined | FormValidateOrFn<TValues>,
	undefined | FormAsyncValidateOrFn<TValues>,
	undefined | FormValidateOrFn<TValues>,
	undefined | FormAsyncValidateOrFn<TValues>,
	undefined | FormValidateOrFn<TValues>,
	undefined | FormAsyncValidateOrFn<TValues>,
	undefined | FormValidateOrFn<TValues>,
	undefined | FormAsyncValidateOrFn<TValues>,
	undefined | FormAsyncValidateOrFn<TValues>,
	unknown
>

type AppFormApi<TValues> = ReactFormExtendedApi<
	TValues,
	undefined | FormValidateOrFn<TValues>,
	undefined | FormValidateOrFn<TValues>,
	undefined | FormAsyncValidateOrFn<TValues>,
	undefined | FormValidateOrFn<TValues>,
	undefined | FormAsyncValidateOrFn<TValues>,
	undefined | FormValidateOrFn<TValues>,
	undefined | FormAsyncValidateOrFn<TValues>,
	undefined | FormValidateOrFn<TValues>,
	undefined | FormAsyncValidateOrFn<TValues>,
	undefined | FormAsyncValidateOrFn<TValues>,
	unknown
>

export const FormResetVersion: Context<number> = createContext(0)

export function useAppForm<TValues>(
	defaultValues: TValues,
	formOptions?: AutoFormOptions<TValues>,
): {
	form: AppFormApi<TValues>
	resetVersion: number
	baseline: TValues
} {
	const [resetVersion, setResetVersion] = useState(0)
	const resetRef = useRef<AnyFormApi['reset'] | undefined>(undefined)
	const providedDefaults = useRef(defaultValues)
	const resetDefaults = useRef<{ provided: TValues; values: TValues } | undefined>(undefined)
	providedDefaults.current = defaultValues
	if (resetDefaults.current?.provided !== defaultValues) resetDefaults.current = undefined
	const baseline = resetDefaults.current?.values ?? defaultValues

	const opts = useMemo(() => {
		const listeners = formOptions?.listeners
		return {
			...formOptions,
			defaultValues: baseline,
			listeners: {
				...listeners,
				onMount: (
					event: Parameters<
						NonNullable<NonNullable<AutoFormOptions<TValues>['listeners']>['onMount']>
					>[0],
				) => {
					// React Form's returned facade differs from this core instance.
					// Both must share the reset that ends renderer editing sessions.
					if (resetRef.current) event.formApi.reset = resetRef.current
					listeners?.onMount?.(event)
				},
			},
		}
	}, [baseline, formOptions])

	const form = useForm(opts)
	const resetWithDrafts = useMemo(() => {
		const reset = form.reset
		const wrapped: typeof reset = (...args) => {
			const [values, options] = args
			if (values !== undefined && !options?.keepDefaultValues)
				resetDefaults.current = { provided: providedDefaults.current, values }
			reset(...args)
			setResetVersion((current) => current + 1)
		}
		return wrapped
	}, [form])
	form.reset = resetWithDrafts
	resetRef.current = resetWithDrafts
	return { form, resetVersion, baseline }
}

// -------- Context（暴露同一表单实例与渲染数据） ----------
export interface AutoFormContext<TValues extends Record<string, unknown>> {
	form: ReturnType<typeof useAppForm<TValues>>['form']
	sections: AutoFormSectionPlan[]
	hiddenFields: AutoFormPlannedField[]
	defaultValues: Record<string, unknown>
	submit: () => Promise<void>
	reset: (values?: Record<string, unknown>) => void
}
export const AutoFormCtx: Context<AutoFormContext<Record<string, unknown>> | null> =
	createContext<AutoFormContext<Record<string, unknown>> | null>(null)

export function useAutoFormContext<
	TValues extends Record<string, unknown> = Record<string, unknown>,
>(): AutoFormContext<TValues> {
	const ctx = useContext(AutoFormCtx)
	if (!ctx) {
		throw new Error(DEFAULT_TEXTS.errors.autoFormContextMissing)
	}
	return ctx as AutoFormContext<TValues>
}
