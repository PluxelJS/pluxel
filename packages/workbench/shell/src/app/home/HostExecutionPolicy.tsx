import { m } from '#i18n/messages'
import { Alert, Button, Group, Modal, NumberInput, Stack, Text } from '@mantine/core'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import type { HostExecutionPolicyField, HostPolicyPatch } from '@pluxel/host'
import type { PolicyResult } from '@pluxel/services/management/client'
import { runtimeErrorMessage, useRuntimeManagementClient } from '../../runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { managementQueryKeys, refetchManagementQuery } from '../managementQuery'
import { refreshPluginReadModels } from '../plugins/pluginReadModels'

const fieldNames: HostExecutionPolicyField[] = [
	'startTimeoutMs',
	'drainTimeoutMs',
	'startConcurrency',
	'stopConcurrency',
]
type Draft = {
	revision: string
	values: Partial<Record<HostExecutionPolicyField, string | number>>
}

export interface HostExecutionPolicyProps {
	trigger?: 'button' | 'none'
	opened?: boolean
	onOpenChange?: (opened: boolean) => void
}

export function HostExecutionPolicy({
	trigger = 'button',
	opened: controlledOpened,
	onOpenChange,
}: HostExecutionPolicyProps = {}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const [uncontrolledOpened, setUncontrolledOpened] = useState(false)
	const opened = controlledOpened ?? uncontrolledOpened
	const setOpened = (next: boolean) => {
		if (controlledOpened === undefined) setUncontrolledOpened(next)
		onOpenChange?.(next)
	}
	return (
		<>
			{trigger === 'button' ? (
				<Button size="sm" variant="default" onClick={() => setOpened(true)}>
					{m['home.policyButton']({}, opts)}
				</Button>
			) : null}
			<Modal
				opened={opened}
				onClose={() => setOpened(false)}
				title={m['home.policyModalTitle']({}, opts)}
			>
				{opened ? <ExecutionPolicyEditor /> : null}
			</Modal>
		</>
	)
}

function ExecutionPolicyEditor() {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const management = useRuntimeManagementClient()
	const queryClient = useQueryClient()
	const queryKey = managementQueryKeys.hostPolicy()
	const query = useQuery({ queryKey, queryFn: () => management.policy.get() })
	const [draft, setDraft] = useState<Draft>()
	const refreshDraftBaseline = async () => {
		await refetchManagementQuery(queryClient, queryKey)
		const current = queryClient.getQueryData<PolicyResult>(queryKey)
		if (current?.ok) {
			setDraft((value) => value && { ...value, revision: current.managedRevision })
		}
	}
	const mutation = useMutation({
		mutationFn: (input: { patch: HostPolicyPatch; revision: string }) =>
			management.policy.patch(input.patch, { expectedManagedRevision: input.revision }),
		onMutate: () => queryClient.cancelQueries({ queryKey, exact: true }),
		onSuccess: async (result) => {
			if (result.ok) {
				await queryClient.cancelQueries({ queryKey, exact: true })
				queryClient.setQueryData(queryKey, result)
				setDraft(undefined)
			} else if (result.state === 'unknown' || result.code === 'revision_conflict') {
				await refreshDraftBaseline()
			}
			await refreshPluginReadModels(queryClient)
		},
		onError: async () => {
			await Promise.all([refreshDraftBaseline(), refreshPluginReadModels(queryClient)])
		},
	})
	const policy = query.data?.ok ? query.data : undefined
	const rejected = mutation.data?.ok === false ? mutation.data : undefined
	const warning = rejected?.state === 'unknown' || mutation.isError
	const error =
		rejected?.message ??
		(mutation.error || query.error
			? runtimeErrorMessage(mutation.error ?? query.error)
			: query.data?.ok === false
				? query.data.message
				: undefined)
	const title = warning
		? m['home.policyErrVerify']({}, opts)
		: rejected?.code === 'revision_conflict'
			? m['home.policyErrConflict']({}, opts)
			: m['home.policyErrFailed']({}, opts)
	return (
		<Stack gap="sm">
			{error ? (
				<Alert color={warning ? 'yellow' : 'red'} title={title}>
					{error}
				</Alert>
			) : null}
			{policy ? (
				<ExecutionPolicyForm
					policy={policy}
					values={draft?.values}
					pending={mutation.isPending}
					onChange={(field, value) =>
						setDraft((previous) => ({
							revision: previous?.revision ?? policy.managedRevision,
							values: { ...previous?.values, [field]: value },
						}))
					}
					save={(patch) =>
						mutation.mutate({ patch, revision: draft?.revision ?? policy.managedRevision })
					}
				/>
			) : query.isPending ? (
				<Text size="sm">{m['home.policyLoading']({}, opts)}</Text>
			) : (
				<Button variant="default" onClick={() => void query.refetch()}>
					{m['common.reload']({}, opts)}
				</Button>
			)}
		</Stack>
	)
}

function ExecutionPolicyForm({
	policy,
	values,
	pending,
	onChange,
	save,
}: {
	policy: Extract<PolicyResult, { ok: true }>
	values: Draft['values'] | undefined
	pending: boolean
	onChange(field: HostExecutionPolicyField, value: string | number): void
	save(patch: HostPolicyPatch): void
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const fields: Record<HostExecutionPolicyField, string> = {
		startTimeoutMs: m['home.policyFieldStartTimeout']({}, opts),
		drainTimeoutMs: m['home.policyFieldDrainTimeout']({}, opts),
		startConcurrency: m['home.policyFieldStartConcurrency']({}, opts),
		stopConcurrency: m['home.policyFieldStopConcurrency']({}, opts),
	}
	const changed = fieldNames.filter(
		(field) =>
			values?.[field] !== undefined && values[field] !== (policy.managedInput[field] ?? ''),
	)
	const valid = changed.every((field) => {
		const value = values?.[field]
		return (
			value === '' ||
			(typeof value === 'number' &&
				Number.isSafeInteger(value) &&
				value >= 1 &&
				(!field.endsWith('TimeoutMs') || value <= 2_147_483_647))
		)
	})
	const canSave = !policy.readonly && !pending && valid && changed.length > 0
	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault()
		if (!canSave) return
		const set: Partial<Record<HostExecutionPolicyField, number>> = {}
		const reset: HostExecutionPolicyField[] = []
		for (const field of changed) {
			const value = values?.[field]
			if (typeof value === 'number') set[field] = value
			else reset.push(field)
		}
		save({ ...set, reset })
	}
	return (
		<form onSubmit={submit}>
			<Stack gap="sm">
				<Text size="sm" c="dimmed">
					{m['home.policyHint']({}, opts)}
				</Text>
				{policy.readonly ? <Text size="sm">{m['home.policyReadonly']({}, opts)}</Text> : null}
				{fieldNames.map((field) => {
					const source = {
						declared: m['home.policySourceDeclared']({}, opts),
						saved: m['home.policySourceSaved']({}, opts),
						default: m['home.policySourceDefault']({}, opts),
					}[policy.sources[field]]
					const adopted = policy.pendingExecutionFields.includes(field)
						? m['home.policyAppliedPending'](
								{ applied: policy.appliedExecution[field], effective: policy.effective[field] },
								opts,
							)
						: m['home.policyApplied']({ applied: policy.appliedExecution[field] }, opts)
					const shadowed = policy.shadowedFields.includes(field)
						? ` · ${m['plugin.policy.shadowed']({}, opts)}`
						: ''
					return (
						<NumberInput
							key={field}
							label={fields[field]}
							description={`${adopted} · ${policy.mode[field]} · ${source}${shadowed}`}
							value={values?.[field] ?? policy.managedInput[field] ?? ''}
							placeholder={m['home.policyPlaceholderInherit']({}, opts)}
							min={1}
							max={field.endsWith('TimeoutMs') ? 2_147_483_647 : Number.MAX_SAFE_INTEGER}
							allowDecimal={false}
							clampBehavior="none"
							hideControls
							disabled={policy.readonly || pending}
							onChange={(value) => onChange(field, value)}
						/>
					)
				})}
				<Group justify="flex-end">
					<Button type="submit" disabled={!canSave} loading={pending}>
						{m['common.save']({}, opts)}
					</Button>
				</Group>
			</Stack>
		</form>
	)
}
