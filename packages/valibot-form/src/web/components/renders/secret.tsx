import { Button, Group, Text, TextInput } from '@mantine/core'
import { useContext, type ReactElement } from 'react'
import type { SecretFieldNode } from '../../../core/fields'
import { FieldChrome } from '../chrome/FieldChrome'
import { useFormTexts } from '../internal/formTexts'
import {
	SecretFields,
	editSecretDraft,
	readSecretDraft,
	removeSecretDraft,
	secretDraftAction,
} from '../internal/secretDraft'
import { normalizeErrorMessages, triggerFormEvents, type RendererProps } from './types'

export function SecretField({
	node,
	path,
	value,
	errors,
	inputProps,
}: RendererProps<SecretFieldNode>): ReactElement {
	const settings = useContext(SecretFields)
	const texts = useFormTexts()
	const matches = (candidate: readonly string[]) =>
		candidate.length === path.length && candidate.every((key, index) => key === path[index])
	const saved = settings?.secrets.find((entry) => matches(entry.path))
	const disabled =
		inputProps.disabled ||
		inputProps.readOnly ||
		(settings !== undefined && !settings.writable) ||
		Boolean(saved?.readonly)
	const draft = readSecretDraft(value)
	const clearing = draft && secretDraftAction(draft) === 'remove'
	const error = draft && 'message' in draft ? draft.message : undefined
	const description = !saved
		? texts.secret.unset
		: saved.source === 'saved'
			? texts.secret.saved
			: saved.source === 'sealed'
				? texts.secret.sealedVault
				: saved.source === 'code'
					? texts.secret.hostDeclared
					: (saved.name ?? saved.source)
	return (
		<FieldChrome
			label={node.meta.label}
			required={node.required}
			description={node.meta.description}
			errors={[...normalizeErrorMessages(errors), ...(error ? [error] : [])]}
			errorId={inputProps.errorId}
		>
			<Group gap="xs" align="center" wrap="nowrap">
				<TextInput
					style={{ flex: 1 }}
					type="password"
					autoComplete="new-password"
					id={inputProps.id}
					aria-label={node.meta.label}
					aria-describedby={inputProps['aria-describedby']}
					placeholder={
						node.valueKind === 'binary' ? 'Base64' : node.valueKind === 'json' ? 'JSON' : undefined
					}
					disabled={disabled}
					maxLength={node.maxLength}
					value={draft && 'text' in draft ? draft.text : ''}
					onBlur={inputProps.onBlur}
					onChange={(event) =>
						triggerFormEvents(
							inputProps,
							editSecretDraft(event.currentTarget.value, node, texts.secret),
						)
					}
				/>
				{!disabled && (saved?.source === 'saved' || draft) && (
					<Button
						type="button"
						variant="subtle"
						size="compact-xs"
						onClick={() =>
							triggerFormEvents(
								inputProps,
								clearing || saved?.source !== 'saved' ? undefined : removeSecretDraft,
							)
						}
					>
						{clearing || saved?.source !== 'saved' ? texts.secret.undo : texts.secret.clear}
					</Button>
				)}
			</Group>
			<Text c="dimmed" size="xs">
				{clearing ? texts.secret.clearOnSave : description}
			</Text>
		</FieldChrome>
	)
}
