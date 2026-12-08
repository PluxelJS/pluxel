import { createAtom, shallow, useSelector } from '@tanstack/react-store'
import type { ConfigPatch } from '@pluxel/services/management/client'
import { useState } from 'react'
import { hasInvalidSecretDraft, type useAutoFormCtx } from 'valibot-form/web'

export type ConfigFormState = {
	dirty: boolean
	canSubmit: boolean
	submitting: boolean
}

export type ConfigSectionForm = {
	form: ReturnType<typeof useAutoFormCtx>['form']
	baseline: Record<string, unknown>
	changes: { get(): ConfigPatch }
	reset: () => void
	acceptSaved: (values: Record<string, unknown>, submitted: Record<string, unknown>) => void
}

/** TanStack tracks the registered form stores; React reads only the action dock's flags. */
export function useConfigForms() {
	const [registry] = useState(createConfigForms)
	const formStates = useSelector(registry.states)
	return {
		forms: registry.forms,
		states: registry.states,
		registerForm: registry.registerForm,
		formStates,
	}
}

function createConfigForms() {
	const forms = createAtom<Record<string, ConfigSectionForm>>({})
	const states = createAtom<Record<string, ConfigFormState>>(
		() =>
			Object.fromEntries(
				Object.entries(forms.get()).map(([key, { form, changes }]) => {
					const { canSubmit, values, isSubmitting: submitting } = form.store.get()
					const patch = changes.get()
					const invalidSecret = hasInvalidSecretDraft(values)
					const dirty = Boolean(patch.set || patch.remove?.length) || invalidSecret
					return [key, { dirty, canSubmit: canSubmit && !invalidSecret, submitting }]
				}),
			),
		{
			compare: (left, right) =>
				Object.keys(left).length === Object.keys(right).length &&
				Object.entries(left).every(([key, state]) => shallow(state, right[key])),
		},
	)
	return {
		states,
		forms,
		registerForm(key: string, bridge: ConfigSectionForm) {
			forms.set((current) => ({ ...current, [key]: bridge }))
			return () => {
				forms.set((current) => {
					if (current[key] !== bridge) return current
					const next = { ...current }
					delete next[key]
					return next
				})
			}
		},
	}
}
