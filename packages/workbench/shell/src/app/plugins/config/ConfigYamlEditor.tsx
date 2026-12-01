import { Button, Group, Stack, Text, Textarea } from '@mantine/core'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import type { PluginNodeAddress } from '@pluxel/core'
import { useRuntimeManagementClient } from '../../../runtime'
import { useOptionalWorkbenchDocument } from '../../workbench/document'
import { useOptionalWorkspaceSession } from '../../workbench/workspaceContext'
import {
	commitPluginConfig,
	refreshPluginConfig,
	type PluginConfigSnapshot,
} from './usePluginConfig'

type Baseline = { text: string; revision: string; keys: readonly string[] }

export function ConfigYamlEditor({
	owner,
	snapshot,
	onDirtyChange,
}: {
	owner: PluginNodeAddress
	snapshot: PluginConfigSnapshot
	onDirtyChange: (dirty: boolean) => void
}) {
	const management = useRuntimeManagementClient()
	const cache = useQueryClient()
	const document = useOptionalWorkbenchDocument()
	const workspace = useOptionalWorkspaceSession()
	const [baseline, setBaseline] = useState<Baseline>()
	const [draft, setDraft] = useState<string>()
	const [pending, setPending] = useState(false)
	const [message, setMessage] = useState('')
	const guard = useRef(false)
	const dirty = draft !== undefined && draft !== baseline?.text
	useEffect(() => {
		let current = true
		async function renderBaseline() {
			const input = snapshot.managedInput ?? {}
			try {
				const codec = await import('@pluxel/host/config-yaml')
				const text = await codec.stringifyConfigYaml(input)
				if (current) {
					setBaseline({ text, revision: snapshot.managedRevision, keys: Object.keys(input) })
					setDraft(undefined)
				}
			} catch (error) {
				if (current) setMessage(String(error))
			}
		}
		if (!dirty && !pending) void renderBaseline()
		return () => {
			current = false
		}
	}, [snapshot, dirty, pending])

	async function save() {
		if (!baseline || !dirty || guard.current || snapshot.readonly) return
		guard.current = true
		setPending(true)
		setMessage('')
		let submitted = false
		try {
			const codec = await import('@pluxel/host/config-yaml')
			const set = codec.parseConfigYaml(draft!)
			submitted = true
			const result = await management.config.patch(
				owner,
				{ set, remove: baseline.keys.map((k) => [k]) },
				{ expectedManagedRevision: baseline.revision },
			)
			if (result.ok === false) {
				setMessage(
					result.code === 'validation_failed'
						? Object.values(result.errors)
								.flatMap((group) => Object.values(group).flat())
								.map((issue) => issue.path.join('.') + ' ' + issue.message)
								.join('\n')
						: result.message,
				)
				if (result.code === 'revision_conflict' || result.state === 'unknown')
					await refreshPluginConfig(cache, owner)
				return
			}
			commitPluginConfig(cache, owner, result)
			state.current.dirty = false
			state.current.token++
			setDraft(undefined)
			setBaseline({
				text: draft!,
				keys: Object.keys(result.managedInput ?? {}),
				revision: result.managedRevision,
			})
			setMessage(
				result.application === 'applied'
					? '当前运行代已采用。'
					: result.application === 'deferred'
						? '已保存，节点下次启动时采用。'
						: (result.applyFailure?.message ?? '已保存，运行代尚未采用。'),
			)
		} catch (error) {
			setMessage(error instanceof Error ? error.message : String(error))
			if (submitted) await refreshPluginConfig(cache, owner)
		} finally {
			guard.current = false
			setPending(false)
		}
	}
	const state = useRef({ dirty, draft, baseline, pending, token: 0, save })
	const last = state.current
	const changed = draft !== last.draft || pending !== last.pending || baseline !== last.baseline
	state.current = { dirty, draft, baseline, pending, token: last.token + Number(changed), save }
	useEffect(() => {
		if (!document) return
		const editor = {
			getState: () => ({
				hasUnsavedChanges: state.current.dirty,
				token: String(state.current.token),
			}),
			isWritePending: () => guard.current,
			save: () => state.current.save(),
		}
		document.state.editor = editor
		return () => {
			if (document.state.editor === editor) document.state.editor = undefined
		}
	}, [document])
	useEffect(() => {
		onDirtyChange(dirty || pending)
		workspace?.notifyContentState()
	}, [dirty, pending, onDirtyChange, workspace])
	return (
		<Stack gap="xs">
			<Textarea
				label="保存层输入（YAML）"
				rows={12}
				spellCheck={false}
				readOnly={snapshot.readonly || pending || !baseline}
				value={draft ?? baseline?.text ?? ''}
				onChange={(event) => setDraft(event.currentTarget.value)}
			/>
			<Group gap="xs">
				<Button
					size="xs"
					loading={pending}
					disabled={!dirty || snapshot.readonly}
					onClick={() => void save()}
				>
					保存 YAML
				</Button>
				<Button
					size="xs"
					variant="subtle"
					disabled={!dirty || pending}
					onClick={() => {
						setDraft(undefined)
						setMessage('')
					}}
				>
					撤销草稿
				</Button>
			</Group>
			{message && (
				<Text size="sm" role="status">
					{message}
				</Text>
			)}
		</Stack>
	)
}
