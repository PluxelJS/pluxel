import { NumberInput, Text } from '@mantine/core'
import type { ReactElement } from 'react'
import { FieldChrome } from '../chrome/FieldChrome'
import { useFormLocale } from '../internal/formTexts'
import { cleanProps } from '../../utils/propHelpers'
import { normalizeErrorMessages, type ScalarRendererProps, triggerFormEvents } from './types'

export function NumberField(props: ScalarRendererProps<'number'>): ReactElement {
	const { node, errors, inputProps, value } = props
	const locale = useFormLocale()
	const info = node
	const baseErrors = normalizeErrorMessages(errors)
	const parsed =
		typeof value === 'number' ? value : value == null || value === '' ? '' : Number(value)
	const currentValue = Number.isNaN(parsed) ? '' : parsed
	const formatted =
		info.format && typeof value === 'number' && Number.isFinite(value)
			? new Intl.NumberFormat(locale, info.format).format(value)
			: undefined

	return (
		<FieldChrome
			{...cleanProps({
				label: node.meta.label,
				required: node.required,
				description: node.meta.description,
				help: node.meta.help,
				hint: node.meta.hint,
				badge: node.meta.badge,
				errors: baseErrors,
				errorId: inputProps.errorId,
				descriptionId: inputProps.descriptionId,
				hideLabel: node.meta.hideLabel,
				hideRequired: node.meta.hideRequired,
			})}
		>
			<NumberInput
				value={currentValue}
				{...cleanProps({
					onChange: (val: number | string) => {
						const parsedValue = val === '' || val === undefined ? undefined : Number(val)
						const safe = Number.isNaN(parsedValue) ? undefined : parsedValue
						triggerFormEvents(inputProps, safe)
					},
					onBlur: inputProps.onBlur,
					onKeyDown: inputProps.onKeyDown,
					name: inputProps.name,
					id: inputProps.id,
					error: inputProps['aria-invalid'],
					attributes: {
						input: {
							'aria-invalid': inputProps['aria-invalid'],
							'aria-describedby': inputProps['aria-describedby'],
						},
					},
					placeholder: info.placeholder,
					min: info.min,
					max: info.max,
					allowDecimal: info.integer === true ? false : undefined,
					step: info.step ?? (info.integer ? 1 : undefined),
					disabled: inputProps.disabled,
					readOnly: inputProps.readOnly,
					'aria-label': node.meta.label,
				})}
			/>
			{formatted !== undefined ? (
				<Text size="xs" c="dimmed">
					{formatted}
				</Text>
			) : null}
		</FieldChrome>
	)
}
