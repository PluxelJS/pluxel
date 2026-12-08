import { Button, Group, Text, TextInput } from '@mantine/core'
import { useContext } from 'react'
import type { SecretFieldNode } from '../../../core/fields'
import { FieldChrome } from '../chrome/FieldChrome'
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
}: RendererProps<SecretFieldNode>) {
	const settings = useContext(SecretFields)
	const matches = (candidate: readonly string[]) =>
		candidate.length === path.length && candidate.every((key, index) => key === path[index])
	const saved = settings?.secrets.find((entry) => matches(entry.path))
	const shadowed = settings?.shadowedPaths?.some(matches)
	const disabled =
		inputProps.disabled ||
		inputProps.readOnly ||
		(settings !== undefined && !settings.writable) ||
		(saved?.readonly && (!settings?.preferSaved || shadowed))
	const draft = readSecretDraft(value)
	const clearing = draft && secretDraftAction(draft) === 'remove'
	const error = draft && 'message' in draft ? draft.message : undefined
	const description = !saved
		? '未设置'
		: saved.source === 'saved'
			? '已保存'
			: saved.source === 'sealed'
				? '来自密封 Vault'
				: saved.source === 'code'
					? '来自宿主声明'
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
						triggerFormEvents(inputProps, editSecretDraft(event.currentTarget.value, node))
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
						{clearing || saved?.source !== 'saved' ? '撤销' : '清除'}
					</Button>
				)}
			</Group>
			<Text c="dimmed" size="xs">
				{clearing ? '保存时清除' : description}
			</Text>
		</FieldChrome>
	)
}
