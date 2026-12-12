import { Switch } from '@mantine/core'
import type { ReactElement } from 'react'
import { FieldChrome } from '../chrome/FieldChrome'
import { cleanProps } from '../../utils/propHelpers'
import { normalizeErrorMessages, type ScalarRendererProps, triggerFormEvents } from './types'

export function BooleanField(props: ScalarRendererProps<'boolean'>): ReactElement {
	const { node, errors, inputProps, value } = props
	const baseErrors = normalizeErrorMessages(errors)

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
			<Switch
				checked={Boolean(value)}
				{...cleanProps({
					onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
						triggerFormEvents(inputProps, event.currentTarget.checked),
					onBlur: inputProps.onBlur,
					name: inputProps.name,
					id: inputProps.id,
					error: inputProps['aria-invalid'],
					attributes: {
						input: {
							'aria-invalid': inputProps['aria-invalid'],
							'aria-describedby': inputProps['aria-describedby'],
						},
					},
					disabled: inputProps.disabled,
					readOnly: inputProps.readOnly,
					'aria-label': node.meta.label,
				})}
			/>
		</FieldChrome>
	)
}
