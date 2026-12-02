import { Alert, Button, Group, Stack, Text, Textarea } from '@mantine/core'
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

async function readBaseline(snapshot: PluginConfigSnapshot): Promise<Baseline> {
	const input = snapshot.managedInput ?? {}
	const { stringifyConfigYaml } = await import('@pluxel/host/config-yaml')
	return {
		text: await stringifyConfigYaml(input),
		revision: snapshot.managedRevision,
		keys: Object.keys(input),
	}
}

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
	const [conflicted, setConflicted] = useState(false)
	const [message, setMessage] = useState('')
	const guard = useRef(false)
	const submittedSnapshot = useRef<PluginConfigSnapshot | undefined>(undefined)
	const dirty = draft !== undefined && draft !== baseline?.text
	const newerRevision = baseline !== undefined && baseline.revision !== snapshot.managedRevision

	useEffect(() => {
		if (
			dirty ||
			pending ||
			baseline?.revision === snapshot.managedRevision ||
			submittedSnapshot.current === snapshot
		)
			return
		let active = true
		async function refreshBaseline() {
			try {
				const next = await readBaseline(snapshot)
				if (!active) return
				setBaseline(next)
				setDraft(undefined)
			} catch (error) {
				if (active) setMessage(error instanceof Error ? error.message : String(error))
			}
		}
		void refreshBaseline()
		return () => {
			active = false
		}
	}, [baseline?.revision, snapshot, dirty, pending])

	async function save(action: 'save' | 'replace' | 'inherit' = 'save') {
		if (!baseline || guard.current || snapshot.readonly || (action !== 'inherit' && !dirty)) return
		guard.current = true
		setPending(true)
		setMessage('')
		let submitted = false
		try {
			const latest = action === 'replace'
			const options = {
				expectedManagedRevision: latest ? snapshot.managedRevision : baseline.revision,
			}
			let result
			if (action === 'inherit') {
				submitted = true
				result = await management.config.reset(owner, undefined, options)
			} else {
				const { parseConfigYaml } = await import('@pluxel/host/config-yaml')
				const set = parseConfigYaml(draft!)
				const keys = latest ? Object.keys(snapshot.managedInput ?? {}) : baseline.keys
				submitted = true
				result = await management.config.patch(
					owner,
					{ set, remove: keys.map((key) => [key]) },
					options,
				)
			}
			if (result.ok === false) {
				if (result.code === 'revision_conflict') setConflicted(true)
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

			submittedSnapshot.current = snapshot
			commitPluginConfig(cache, owner, result)
			setBaseline(await readBaseline(result))
			state.current.dirty = false
			state.current.token++
			setDraft(undefined)
			setConflicted(false)
			setMessage(
				result.application === 'applied'
					? '当前运行代已采用。'
					: result.application === 'deferred'
						? '已保存，节点下次启动时采用。'
						: (result.applyFailure?.message ?? '已保存，运行代尚未采用。'),
			)
		} catch (error) {
			setMessage(error instanceof Error ? error.message : String(error))
			if (submitted) await refreshPluginConfig(cache, owner).catch(() => {})
		} finally {
			guard.current = false
			setPending(false)
		}
	}

	function discard() {
		setDraft(undefined)
		setConflicted(false)
		setMessage('')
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
				<Button size="xs" variant="subtle" disabled={!dirty || pending} onClick={discard}>
					撤销草稿
				</Button>
				<Button
					size="xs"
					variant="default"
					disabled={
						!baseline || dirty || pending || snapshot.readonly || snapshot.managedInput === null
					}
					onClick={() => void save('inherit')}
				>
					恢复继承
				</Button>
			</Group>
			{dirty && (conflicted || newerRevision) && (
				<Alert color="yellow" title="保存层修订冲突">
					<Text size="sm">重新提交会用当前草稿替换最新保存层的全部字段。</Text>
					<Group gap="xs" mt="xs">
						<Button
							size="xs"
							variant="default"
							disabled={!newerRevision || pending}
							onClick={discard}
						>
							放弃草稿并加载最新
						</Button>
						<Button
							size="xs"
							disabled={!newerRevision || pending || snapshot.readonly}
							onClick={() => void save('replace')}
						>
							基于最新修订重新提交
						</Button>
					</Group>
				</Alert>
			)}
			{message && (
				<Text size="sm" role="status">
					{message}
				</Text>
			)}
		</Stack>
	)
}
