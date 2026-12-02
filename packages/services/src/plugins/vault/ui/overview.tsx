import {
	Alert,
	Badge,
	Button,
	Group,
	Loader,
	PasswordInput,
	SimpleGrid,
	Stack,
	Text,
} from '@mantine/core'
import { WorkbenchMantineProvider } from '@pluxel/workbench/mantine'
import { useState } from 'react'
import type { VaultAdminState, VaultKeyPair } from '@pluxel/core/vault'
import type { RuntimeSecurityClient } from '../../../management/web/security'
import { overviewQuery, securityOf, vaultScope } from './scope.ts'
import { DeployKeyPanel, ScopedVaultPanel } from './panels.tsx'
import { labelForUnlockSource, labelForVaultState, parseRecipientsDraft } from './model.ts'

export function VaultPanel({
	vault: observed,
	api,
	refresh,
	fetching = false,
}: {
	vault: VaultAdminState
	api: RuntimeSecurityClient['vault']
	refresh(): Promise<unknown>
	fetching?: boolean
}) {
	const [draft, setDraft] = useState<string | null>(null)
	const [identity, setIdentity] = useState('')
	const [busy, setBusy] = useState<'unlock' | 'generate' | 'recipients' | null>(null)
	const [keyPair, setKeyPair] = useState<VaultKeyPair | null>(null)
	const [message, setMessage] = useState<{ error?: true; text: string }>()
	const [operationState, setOperationState] = useState<{
		before: VaultAdminState
		state: VaultAdminState
	}>()
	const vault = operationState?.before === observed ? operationState.state : observed
	const baseline = vault.deploy.recipients.join('\n')
	const recipients = draft ?? baseline
	const canUnlock = !vault.unlocked && vault.backend !== 'bindings'

	async function perform(operation: NonNullable<typeof busy>) {
		setBusy(operation)
		setMessage(undefined)
		try {
			if (operation === 'generate') {
				setKeyPair(await api.generateDeployKey())
				return
			}
			let state: VaultAdminState
			if (operation === 'unlock') {
				state = await api.unlock(identity.trim() ? { identity } : undefined)
				if (!state.unlocked)
					throw new Error(state.lastError?.message ?? '请提供可解锁此 Vault 的部署私钥。')
				setIdentity('')
			} else {
				if (!vault.writable || !vault.unlocked || draft === null) return
				state = await api.setDeployRecipients(parseRecipientsDraft(draft))
				setDraft(null)
				setMessage({ text: '部署接收者已保存。' })
			}
			setOperationState({ before: observed, state })
			await refresh()
		} catch (error) {
			setMessage({ error: true, text: error instanceof Error ? error.message : String(error) })
			if (operation !== 'generate') await refresh().catch(() => {})
		} finally {
			setBusy(null)
		}
	}
	return (
		<Stack p="lg">
			<Group justify="space-between">
				<Group>
					<Badge color={vault.unlocked ? 'green' : 'orange'}>{labelForVaultState(vault)}</Badge>
					{vault.backend !== 'bindings' && (
						<Text size="sm">
							解锁来源　{labelForUnlockSource(vault.unlockedBy)}
							{vault.backend === 'encrypted' &&
								` · 宿主密钥 ${vault.hostIdentityPresent ? '已就绪' : '缺失或由外部管理'}`}
						</Text>
					)}
				</Group>
				<Button
					variant="light"
					loading={fetching}
					disabled={busy !== null}
					onClick={() => void refresh()}
				>
					刷新
				</Button>
			</Group>
			{canUnlock && (
				<Group align="end">
					<PasswordInput
						label="部署私钥（可选）"
						value={identity}
						disabled={busy !== null}
						onChange={(event) => setIdentity(event.currentTarget.value)}
					/>
					<Button
						loading={busy === 'unlock'}
						disabled={busy !== null}
						onClick={() => void perform('unlock')}
					>
						解锁 Vault
					</Button>
				</Group>
			)}
			{vault.lastError && <Alert color="red">{vault.lastError.message}</Alert>}
			{message &&
				(message.error ? (
					<Alert color="red" role="alert">
						{message.text}
					</Alert>
				) : (
					<Text role="status" size="sm">
						{message.text}
					</Text>
				))}
			<SimpleGrid cols={{ base: 1, lg: 2 }}>
				<DeployKeyPanel
					busy={busy}
					dirty={draft !== null && parseRecipientsDraft(recipients).join('\n') !== baseline}
					recipients={recipients}
					keyPair={keyPair}
					onChange={(value) => setDraft(value === baseline ? null : value)}
					onGenerate={() => void perform('generate')}
					onSave={() => void perform('recipients')}
					onAppend={() => {
						if (keyPair)
							setDraft(parseRecipientsDraft(recipients + '\n' + keyPair.publicKey).join('\n'))
					}}
					onDismiss={() => setKeyPair(null)}
					vault={vault}
				/>
				<ScopedVaultPanel api={api} vault={vault} />
			</SimpleGrid>
		</Stack>
	)
}

function VaultPage() {
	const { host } = vaultScope.useWorkbench()
	const query = overviewQuery.useQuery()
	if (query.isPending) return <Loader size="sm" />
	if (!query.data)
		return (
			<Alert color="red">
				{String(query.error)}
				<Button onClick={() => void query.refetch()}>重试</Button>
			</Alert>
		)
	return (
		<VaultPanel
			vault={query.data.state}
			api={securityOf(host).vault}
			refresh={query.refetch}
			fetching={query.isFetching}
		/>
	)
}

function Page() {
	const { host } = vaultScope.useWorkbench()
	return (
		<WorkbenchMantineProvider colorScheme={host.colorScheme}>
			<VaultPage />
		</WorkbenchMantineProvider>
	)
}
export default vaultScope.render(Page)
