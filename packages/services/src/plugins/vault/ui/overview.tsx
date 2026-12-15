import {
	Alert,
	Badge,
	Button,
	Group,
	Loader,
	Paper,
	PasswordInput,
	SimpleGrid,
	Stack,
	Text,
	Title,
} from '@mantine/core'
import { WorkbenchMantineProvider } from '@pluxel/workbench/mantine'
import type { WorkbenchZeroProps } from '@pluxel/workbench/react'
import { useState, type ComponentType, type FormEvent, type ReactElement } from 'react'
import type { VaultAdminState, VaultKeyPair } from '@pluxel/core/vault'
import type { RuntimeSecurityClient } from '../../../management/web/security'
import {
	overviewQuery,
	securityOf,
	vaultPluginsQuery,
	vaultScope,
	vaultScopesQuery,
} from './scope.ts'
import {
	DeployKeyPanel,
	ScopedVaultPanel,
	VaultReadError,
	type VaultCredentialQueries,
} from './panels.tsx'
import {
	labelForUnlockSource,
	labelForVaultState,
	parseRecipientsDraft,
	resolveVaultLocale,
} from './model.ts'

export function VaultPanel({
	vault: observed,
	api,
	refresh,
	fetching = false,
	credentials,
	locale: rawLocale,
}: {
	vault: VaultAdminState
	api: RuntimeSecurityClient['vault']
	refresh(): Promise<unknown>
	fetching?: boolean
	credentials?: VaultCredentialQueries
	locale?: string
}): ReactElement {
	const locale = resolveVaultLocale(rawLocale)
	const isEn = locale === 'en'
	const [draft, setDraft] = useState<string | null>(null)
	const [identity, setIdentity] = useState('')
	const [busy, setBusy] = useState<
		'unlock' | 'generate' | 'recipients' | 'host-key' | 'rotate-data' | null
	>(null)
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

	function refreshAll() {
		void refresh().catch((): void => {})
		if (credentials) {
			void Promise.allSettled([credentials.scopes.refetch(), credentials.plugins.refetch()])
		}
	}

	async function perform(operation: NonNullable<typeof busy>) {
		if (busy !== null) return
		setBusy(operation)
		setMessage(undefined)
		try {
			if (operation === 'generate') {
				setKeyPair(await api.generateVaultDeployKey())
				return
			}
			let state: VaultAdminState | undefined
			if (operation === 'unlock') {
				state = await api.unlock(identity.trim() ? { identity } : undefined)
				if (!state.unlocked)
					throw new Error(
						state.lastError?.message ??
							(isEn
								? 'Provide a deploy private key capable of unlocking this Vault.'
								: '请提供可解锁此 Vault 的部署私钥。'),
					)
				setIdentity('')
				setMessage({ text: isEn ? 'Vault unlocked.' : 'Vault 已解锁。' })
			} else if (operation === 'host-key') {
				await api.ensureHostKey()
				setMessage({ text: isEn ? 'Host key ensured.' : '宿主密钥已就绪。' })
			} else if (operation === 'rotate-data') {
				state = await api.rotateDataKey()
				setMessage({ text: isEn ? 'Data encryption key rotated.' : '数据加密密钥已轮换。' })
			} else {
				if (!vault.writable || !vault.unlocked || draft === null) return
				state = await api.setDeployRecipients(parseRecipientsDraft(draft))
				setDraft(null)
				setMessage({ text: isEn ? 'Deploy recipients saved.' : '部署接收者已保存。' })
			}
			if (state) setOperationState({ before: observed, state })
		} catch (error) {
			setMessage({ error: true, text: error instanceof Error ? error.message : String(error) })
		} finally {
			if (operation === 'unlock') void credentials?.scopes.refetch().catch((): void => {})
			if (operation !== 'generate') await refresh().catch((): void => {})
			setBusy(null)
		}
	}

	const handleUnlockSubmit = (event: FormEvent) => {
		event.preventDefault()
		if (canUnlock) void perform('unlock')
	}

	return (
		<Stack p="lg" gap="md">
			<Paper withBorder p="md" radius="md">
				<Stack gap="sm">
					<Group justify="space-between" align="flex-start" wrap="wrap" gap="sm">
						<Stack gap={6}>
							<Group gap="xs" wrap="wrap">
								<Title order={3} size="h4">
									{isEn ? 'Vault Administration' : 'Vault 密钥库管理'}
								</Title>
								<Badge color={vault.unlocked ? 'teal' : 'orange'} variant="light">
									{labelForVaultState(vault, locale)}
								</Badge>
								<Badge variant="outline" color="gray" size="sm">
									{vault.writable
										? isEn
											? 'Read / Write'
											: '可读写'
										: isEn
											? 'Read-only'
											: '只读'}
								</Badge>
							</Group>
							{vault.backend !== 'bindings' && (
								<Group gap="md" wrap="wrap">
									<Text size="xs" c="dimmed">
										{isEn ? 'Unlock source:' : '解锁来源：'}{' '}
										<Text component="span" size="xs" c="var(--mantine-color-text)" fw={600}>
											{labelForUnlockSource(vault.unlockedBy, locale)}
										</Text>
									</Text>
									{vault.backend === 'encrypted' && (
										<Text size="xs" c="dimmed">
											{isEn ? 'Host key:' : '宿主密钥：'}{' '}
											<Text
												component="span"
												size="xs"
												c={vault.hostIdentityPresent ? 'teal' : 'orange'}
												fw={600}
											>
												{vault.hostIdentityPresent
													? isEn
														? 'Ready'
														: '已就绪'
													: isEn
														? 'Missing or externally managed'
														: '缺失或由外部管理'}
											</Text>
										</Text>
									)}
								</Group>
							)}
						</Stack>
						<Group gap="xs" wrap="wrap">
							{vault.backend === 'encrypted' && vault.writable && !vault.hostIdentityPresent && (
								<Button
									size="xs"
									variant="default"
									loading={busy === 'host-key'}
									disabled={busy !== null}
									onClick={() => void perform('host-key')}
								>
									{isEn ? 'Initialize host key' : '初始化宿主密钥'}
								</Button>
							)}
							{vault.backend === 'encrypted' && vault.writable && vault.unlocked && (
								<Button
									size="xs"
									variant="default"
									loading={busy === 'rotate-data'}
									disabled={busy !== null}
									onClick={() => void perform('rotate-data')}
								>
									{isEn ? 'Rotate data key' : '轮换数据密钥'}
								</Button>
							)}
							<Button
								size="xs"
								variant="light"
								loading={fetching}
								disabled={busy !== null}
								onClick={refreshAll}
							>
								{isEn ? 'Refresh' : '刷新'}
							</Button>
						</Group>
					</Group>

					{canUnlock && (
						<form onSubmit={handleUnlockSubmit}>
							<Group align="end" gap="xs" wrap="wrap">
								<PasswordInput
									size="xs"
									style={{ flex: '1 1 280px', maxWidth: 420 }}
									label={isEn ? 'Deploy private key (optional)' : '部署私钥（可选）'}
									placeholder="AGE-SECRET-KEY-..."
									value={identity}
									disabled={busy !== null}
									onChange={(event) => setIdentity(event.currentTarget.value)}
								/>
								<Button
									size="xs"
									type="submit"
									loading={busy === 'unlock'}
									disabled={busy !== null}
								>
									{isEn ? 'Unlock Vault' : '解锁 Vault'}
								</Button>
							</Group>
						</form>
					)}
				</Stack>
			</Paper>

			{vault.lastError && vault.lastError.message !== message?.text && (
				<Alert color="red">{vault.lastError.message}</Alert>
			)}
			{message &&
				(message.error ? (
					<Alert color="red" role="alert">
						{message.text}
					</Alert>
				) : (
					<Alert color="teal" variant="light" role="status">
						{message.text}
					</Alert>
				))}

			<SimpleGrid cols={{ base: 1, lg: 2 }} spacing="md">
				{credentials && (
					<ScopedVaultPanel api={api} vault={vault} queries={credentials} locale={locale} />
				)}
				<DeployKeyPanel
					busy={busy}
					dirty={draft !== null && parseRecipientsDraft(recipients).join('\n') !== baseline}
					recipients={recipients}
					keyPair={keyPair}
					locale={locale}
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
			</SimpleGrid>
		</Stack>
	)
}

function VaultPage() {
	const { host } = vaultScope.useWorkbench()
	const query = overviewQuery.useQuery()
	const scopes = vaultScopesQuery.useQuery()
	const plugins = vaultPluginsQuery.useQuery()
	const locale = resolveVaultLocale(host.locale)
	const isEn = locale === 'en'
	if (query.isPending)
		return (
			<Group p="lg" gap="xs" role="status">
				<Loader size="sm" />
				<Text size="sm" c="dimmed">
					{isEn ? 'Loading Vault status…' : '正在读取 Vault 状态…'}
				</Text>
			</Group>
		)
	const error = query.status === 'error' && (
		<VaultReadError
			title={isEn ? 'Failed to load Vault' : '无法读取 Vault 状态'}
			query={query}
			locale={locale}
		/>
	)
	if (!query.data) return <Stack p="lg">{error}</Stack>

	return (
		<>
			{error && (
				<Stack px="lg" pt="lg">
					{error}
				</Stack>
			)}
			<VaultPanel
				vault={query.data.state}
				api={securityOf(host).vault}
				refresh={query.refetch}
				fetching={query.isFetching || scopes.isFetching || plugins.isFetching}
				credentials={{ scopes, plugins }}
				locale={host.locale}
			/>
		</>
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
const VaultOverviewPage: ComponentType<WorkbenchZeroProps> = vaultScope.render(Page)
export default VaultOverviewPage
