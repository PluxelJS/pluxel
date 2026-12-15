import { TextInput, Textarea } from '@mantine/core'
import type { ReactElement } from 'react'
import { FieldChrome } from '../chrome/FieldChrome'
import { cleanProps } from '../../utils/propHelpers'
import {
	normalizeErrorMessages,
	type ScalarRendererProps,
	toInputString,
	triggerFormEvents,
} from './types'

export function StringField(props: ScalarRendererProps<'string'>): ReactElement {
	const { node, errors, inputProps, value } = props
	const info = node
	const { control, placeholder, minLength, maxLength, rows = 3 } = info
	const isCode = control === 'code'
	const baseErrors = normalizeErrorMessages(errors)

	const inputNode =
		control === 'textarea' || control === 'code' ? (
			<Textarea
				value={toInputString(value)}
				{...cleanProps({
					onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) =>
						triggerFormEvents(inputProps, event.target.value),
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
					placeholder,
					minRows: rows,
					autosize: true,
					minLength,
					maxLength,
					disabled: inputProps.disabled,
					readOnly: inputProps.readOnly,
					'aria-label': node.meta.label,
				})}
				styles={
					isCode ? { input: { fontFamily: 'var(--mantine-font-family-monospace)' } } : undefined
				}
			/>
		) : (
			<TextInput
				value={toInputString(value)}
				{...cleanProps({
					onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
						triggerFormEvents(inputProps, event.target.value),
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
					placeholder,
					minLength,
					maxLength,
					disabled: inputProps.disabled,
					readOnly: inputProps.readOnly,
					type: control === 'password' ? 'password' : 'text',
					'aria-label': node.meta.label,
				})}
			/>
		)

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
			{inputNode}
		</FieldChrome>
	)
}
