import {
	ActionIcon,
	Alert,
	Badge,
	Button,
	CopyButton,
	FileInput,
	Group,
	Paper,
	PasswordInput,
	SegmentedControl,
	Select,
	SimpleGrid,
	Stack,
	Text,
	Textarea,
	TextInput,
	Title,
	Tooltip,
} from '@mantine/core'
import { formatPluginNodeReference, parsePluginNodeReference } from '@pluxel/core'
import type { VaultAdminState, VaultKeyPair } from '@pluxel/core/vault'
import type { RuntimeSecurityClient } from '@pluxel/services/management/client'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState, type FormEvent } from 'react'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { managementQueryKeys } from '../managementQuery'
import { usePluginOverview } from '../plugins/pluginOverview'

const VAULT_PROVISION_BYTES = 16 * 1024 * 1024
const PAGE_SIZE = 25

function labelForVaultState(vault: VaultAdminState, isEn: boolean): string {
	if (vault.backend === 'bindings')
		return isEn ? 'Deployment bindings (read-only)' : '部署绑定（只读）'
	if (vault.backend === 'sealed')
		return vault.unlocked
			? isEn
				? 'Unlocked sealed bundle (read-only)'
				: '已解锁的发布包（只读）'
			: isEn
				? 'Sealed bundle locked (read-only)'
				: '发布包待解锁（只读）'
	if (vault.unlocked) return isEn ? 'Encrypted Vault unlocked' : '加密 Vault 已解锁'
	return vault.present
		? isEn
			? 'Encrypted Vault locked'
			: '加密 Vault 待解锁'
		: isEn
			? 'Encrypted Vault not initialized'
			: '加密 Vault 尚未初始化'
}

function labelForUnlockSource(source: VaultAdminState['unlockedBy'], isEn: boolean): string {
	if (source === 'host') return isEn ? 'Host key' : '宿主密钥'
	if (source === 'deploy') return isEn ? 'Deploy key' : '部署密钥'
	return '—'
}

function parseRecipientsDraft(input: string): string[] {
	return [
		...new Set(
			input
				.split('\n')
				.map((line) => line.trim())
				.filter(Boolean),
		),
	]
}

export interface VaultSecuritySectionProps {
	vault: VaultAdminState
	api: RuntimeSecurityClient['vault']
	refresh(): Promise<unknown>
	fetching?: boolean
}

export function VaultSecuritySection({
	vault: observed,
	api,
	refresh,
	fetching = false,
}: VaultSecuritySectionProps) {
	const locale = useOptionalAppLocale()
	const isEn = locale === 'en'
	const queryClient = useQueryClient()
	const { overview: pluginOverview } = usePluginOverview()
	const plugins = useMemo(
		() =>
			(pluginOverview?.status.statuses ?? []).map((entry) => ({
				reference: formatPluginNodeReference(entry.address),
				label: entry.label,
				lifecycleState: entry.lifecycleState,
			})),
		[pluginOverview?.status.statuses],
	)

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

	const invalidateVaultAndAudit = () =>
		Promise.allSettled([
			queryClient.invalidateQueries({ queryKey: managementQueryKeys.securityEvents() }),
			queryClient.invalidateQueries({
				queryKey: [...managementQueryKeys.securityOverview(), 'vault-scopes'],
			}),
		])

	async function perform(operation: NonNullable<typeof busy>) {
		setBusy(operation)
		setMessage(undefined)
		try {
			if (operation === 'generate') {
				setKeyPair(await api.generateDeployKey())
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
			} else if (operation === 'host-key') {
				await api.ensureHostKey()
				setMessage({ text: isEn ? 'Host key ensured.' : '宿主密钥已就绪。' })
			} else if (operation === 'rotate-data') {
				await api.rotateDataKey()
				setMessage({ text: isEn ? 'Data encryption key rotated.' : '数据加密密钥已轮换。' })
			} else {
				if (!vault.writable || !vault.unlocked || draft === null) return
				state = await api.setDeployRecipients(parseRecipientsDraft(draft))
				setDraft(null)
				setMessage({ text: isEn ? 'Deploy recipients saved.' : '部署接收者已保存。' })
			}
			if (state) setOperationState({ before: observed, state })
			await Promise.allSettled([refresh(), invalidateVaultAndAudit()])
		} catch (error) {
			setMessage({ error: true, text: error instanceof Error ? error.message : String(error) })
			if (operation !== 'generate') await Promise.allSettled([refresh(), invalidateVaultAndAudit()])
		} finally {
			setBusy(null)
		}
	}

	const handleUnlockSubmit = (event: FormEvent) => {
		event.preventDefault()
		if (busy === null) void perform('unlock')
	}

	return (
		<Stack gap="md" miw={0}>
			<Paper withBorder p="md" radius="md">
				<Stack gap="sm">
					<Group justify="space-between" align="flex-start" wrap="wrap" gap="sm">
						<Stack gap={6}>
							<Group gap="xs" wrap="wrap">
								<Title order={2} size="h4">
									{isEn ? 'Vault Secret Store' : 'Vault 密钥库'}
								</Title>
								<Badge color={vault.unlocked ? 'teal' : 'orange'} variant="light">
									{labelForVaultState(vault, isEn)}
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
											{labelForUnlockSource(vault.unlockedBy, isEn)}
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
								onClick={() => void refresh()}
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

			{vault.lastError && <Alert color="red">{vault.lastError.message}</Alert>}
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
				<ScopedCredentialsCard
					vault={vault}
					api={api}
					plugins={plugins}
					isEn={isEn}
					onMutated={() => void invalidateVaultAndAudit()}
				/>
				<DeployRecipientsCard
					vault={vault}
					recipients={recipients}
					dirty={draft !== null && parseRecipientsDraft(recipients).join('\n') !== baseline}
					busy={busy}
					keyPair={keyPair}
					isEn={isEn}
					onChange={(value) => setDraft(value === baseline ? null : value)}
					onGenerate={() => void perform('generate')}
					onSave={() => void perform('recipients')}
					onAppend={() => {
						if (keyPair)
							setDraft(parseRecipientsDraft(recipients + '\n' + keyPair.publicKey).join('\n'))
					}}
					onDismiss={() => setKeyPair(null)}
				/>
			</SimpleGrid>
		</Stack>
	)
}

function DeployRecipientsCard({
	vault,
	recipients,
	dirty,
	busy,
	keyPair,
	isEn,
	onChange,
	onGenerate,
	onSave,
	onAppend,
	onDismiss,
}: {
	vault: VaultAdminState
	recipients: string
	dirty: boolean
	busy: 'unlock' | 'generate' | 'recipients' | 'host-key' | 'rotate-data' | null
	keyPair: VaultKeyPair | null
	isEn: boolean
	onChange(value: string): void
	onGenerate(): void
	onSave(): void
	onAppend(): void
	onDismiss(): void
}) {
	const editable = vault.writable && vault.unlocked
	const recipientCount = parseRecipientsDraft(recipients).length
	return (
		<Paper withBorder p="md" radius="md" miw={0}>
			<Stack gap="sm">
				<Group justify="space-between" gap="xs" wrap="wrap">
					<Group gap="xs">
						<Text fw={700} size="sm">
							{isEn ? 'Deploy Keys & Recipients' : '部署密钥'}
						</Text>
						<Badge
							color={vault.deploy.identityPresent ? 'green' : 'gray'}
							variant="light"
							size="sm"
						>
							{vault.deploy.env}
						</Badge>
					</Group>
					<Badge variant="outline" color="gray" size="xs">
						{isEn
							? `${recipientCount} ${recipientCount === 1 ? 'recipient' : 'recipients'}`
							: `${recipientCount} 个接收者`}
					</Badge>
				</Group>
				<Textarea
					label={isEn ? 'Deploy recipient public keys' : '部署接收者公钥'}
					description={
						isEn
							? 'One age public key per line. Secrets are encrypted for all listed recipients.'
							: '每行一条 age 公钥'
					}
					minRows={3}
					maxRows={6}
					autosize
					disabled={!editable || busy !== null}
					value={recipients}
					onChange={(event) => onChange(event.currentTarget.value)}
					placeholder="age1..."
					styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
				/>
				<Group gap="xs" wrap="wrap">
					<Button
						variant="light"
						size="xs"
						disabled={busy !== null}
						loading={busy === 'generate'}
						onClick={onGenerate}
					>
						{isEn ? 'Generate deploy key' : '生成部署密钥'}
					</Button>
					<Button
						size="xs"
						disabled={!editable || !dirty || busy !== null}
						loading={busy === 'recipients'}
						onClick={onSave}
					>
						{isEn ? 'Save recipients' : '保存接收者'}
					</Button>
				</Group>
				{keyPair && (
					<Paper withBorder p="sm" radius="sm" style={{ background: 'var(--plx-raised)' }}>
						<Stack gap="xs">
							<Text size="xs" fw={650}>
								{isEn ? 'Newly generated key pair' : '新生成的部署密钥对'}
							</Text>
							<TextInput
								size="xs"
								label={isEn ? 'New deploy public key' : '新部署公钥'}
								value={keyPair.publicKey}
								readOnly
								styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
							/>
							<TextInput
								size="xs"
								label={isEn ? 'Deploy environment variable' : '部署环境变量'}
								value={keyPair.envName}
								readOnly
								styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
							/>
							<PasswordInput
								size="xs"
								label={isEn ? 'New deploy private key' : '新部署私钥'}
								value={keyPair.privateKey}
								readOnly
								styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
							/>
							<Text size="xs" c="dimmed">
								{isEn
									? 'Store this private key in your secret manager before closing. It cannot be retrieved again.'
									: '离开此页前，将私钥保存到密钥管理系统。关闭后只能重新生成密钥。'}
							</Text>
							<Group gap="xs" wrap="wrap">
								<CopyButton value={keyPair.privateKey}>
									{({ copied, copy }) => (
										<Button size="xs" variant="light" onClick={copy}>
											{copied
												? isEn
													? 'Copied'
													: '已复制'
												: isEn
													? 'Copy private key'
													: '复制私钥'}
										</Button>
									)}
								</CopyButton>
								<CopyButton value={`${keyPair.envName}=${keyPair.privateKey}`}>
									{({ copied, copy }) => (
										<Button size="xs" variant="default" onClick={copy}>
											{copied
												? isEn
													? 'Copied .env'
													: '已复制 .env'
												: isEn
													? 'Copy .env line'
													: '复制 .env 行'}
										</Button>
									)}
								</CopyButton>
								{editable && (
									<Button size="xs" variant="default" disabled={busy !== null} onClick={onAppend}>
										{isEn ? 'Add public key to recipients' : '将公钥加入接收者'}
									</Button>
								)}
								<Button size="xs" variant="subtle" onClick={onDismiss}>
									{isEn ? 'Dismiss key' : '关闭密钥'}
								</Button>
							</Group>
						</Stack>
					</Paper>
				)}
			</Stack>
		</Paper>
	)
}

function ScopedCredentialsCard({
	vault,
	api,
	plugins,
	isEn,
	onMutated,
}: {
	vault: VaultAdminState
	api: RuntimeSecurityClient['vault']
	plugins: ReadonlyArray<{
		reference: string
		label: string
		lifecycleState: 'running' | 'stopped'
	}>
	isEn: boolean
	onMutated(): void
}) {
	const [reference, setReference] = useState(() => {
		if (typeof window === 'undefined') return ''
		return new URLSearchParams(window.location.search).get('plugin') ?? ''
	})
	const [namespace, setNamespace] = useState('')
	const [showAddScope, setShowAddScope] = useState(false)
	const [manualMode, setManualMode] = useState(false)
	const [kind, setKind] = useState<'kv' | 'blob'>('kv')
	const [kvMode, setKvMode] = useState<'text' | 'json'>('text')
	const [page, setPage] = useState<readonly string[]>()
	const [pending, setPending] = useState(false)
	const [confirmDelete, setConfirmDelete] = useState(false)
	const [message, setMessage] = useState<{ error?: true; text: string }>()
	const [key, setKey] = useState('')
	const [value, setValue] = useState('')
	const [file, setFile] = useState<File | null>(null)
	const readable = vault.unlocked || vault.backend === 'bindings'
	const writable = vault.writable && vault.unlocked

	const scopesQuery = useQuery({
		queryKey: [
			...managementQueryKeys.securityOverview(),
			'vault-scopes',
			vault.unlocked,
			vault.backend,
		],
		queryFn: () => api.scopes(),
	})
	const scopes = useMemo(() => scopesQuery.data ?? [], [scopesQuery.data])

	const labelByReference = useMemo(
		() => new Map(plugins.map((plugin) => [plugin.reference, plugin.label])),
		[plugins],
	)

	const totals = useMemo(() => {
		let kv = 0
		let blobs = 0
		let hasCounts = false
		for (const item of scopes) {
			if (item.kvCount !== null) {
				kv += item.kvCount
				hasCounts = true
			}
			if (item.blobCount !== null) {
				blobs += item.blobCount
				hasCounts = true
			}
		}
		return { kv, blobs, hasCounts }
	}, [scopes])

	const pluginOptions = useMemo(
		() =>
			plugins.map((plugin) => ({
				value: plugin.reference,
				label: `${plugin.label} (${plugin.lifecycleState === 'running' ? (isEn ? 'running' : '运行中') : isEn ? 'stopped' : '已停止'})`,
			})),
		[isEn, plugins],
	)

	function scope(overrideRef?: string, overrideNamespace?: string) {
		const ref = (overrideRef ?? reference).trim()
		const ns = (overrideNamespace ?? namespace).trim()
		const owner = parsePluginNodeReference(ref)
		if (formatPluginNodeReference(owner) !== ref)
			throw new TypeError(
				isEn ? 'Enter a canonical plugin node reference.' : '请输入规范的插件节点引用。',
			)
		return { owner, ...(ns ? { namespace: ns } : {}) }
	}
	function clear() {
		setPage(undefined)
		setMessage(undefined)
		setConfirmDelete(false)
		setValue('')
		setFile(null)
	}
	async function perform(
		action: 'list' | 'set' | 'delete',
		options?: {
			after?: string
			overrideRef?: string
			overrideNamespace?: string
			overrideKind?: 'kv' | 'blob'
		},
	) {
		setPending(true)
		setMessage(undefined)
		setConfirmDelete(false)
		const targetKind = options?.overrideKind ?? kind
		try {
			const selected = scope(options?.overrideRef, options?.overrideNamespace)
			if (action === 'list') {
				const result = await api.metadata(
					{ ...selected, ...(targetKind === 'kv' ? { kv: true } : { blobs: true }) },
					{ limit: PAGE_SIZE, ...(options?.after === undefined ? {} : { after: options.after }) },
				)
				setPage(result.kv?.map((record) => record.key) ?? result.blobs ?? [])
				return
			}
			const trimmedKey = key.trim()
			const destination = { ...selected, key: trimmedKey, kind: targetKind }
			if (action === 'delete') await api.provision({ ...destination, action })
			else if (targetKind === 'kv') {
				let payload: unknown
				if (kvMode === 'text') {
					payload = value
				} else {
					try {
						payload = JSON.parse(value)
					} catch {
						throw new TypeError(isEn ? 'Enter valid JSON value.' : '请输入有效的 JSON 值。')
					}
				}
				await api.provision({ ...destination, kind: targetKind, action, value: payload })
			} else {
				if (!file || file.size > VAULT_PROVISION_BYTES)
					throw new TypeError(isEn ? 'Choose a file up to 16 MiB.' : '请选择 16 MiB 以内的文件。')
				const bytes = new Uint8Array(await file.arrayBuffer())
				try {
					await api.provision({ ...destination, kind: targetKind, action, bytes })
				} finally {
					bytes.fill(0)
				}
			}
			clear()
			onMutated()
			setMessage({
				text:
					action === 'delete'
						? isEn
							? `Deleted credential "${trimmedKey}".`
							: `已删除凭据「${trimmedKey}」。`
						: isEn
							? `Saved credential "${trimmedKey}".`
							: `已保存凭据「${trimmedKey}」。`,
			})
			if (readable) {
				const refreshed = await api.metadata(
					{ ...selected, ...(targetKind === 'kv' ? { kv: true } : { blobs: true }) },
					{ limit: PAGE_SIZE },
				)
				setPage(refreshed.kv?.map((record) => record.key) ?? refreshed.blobs ?? [])
			}
		} catch (error) {
			setMessage({ error: true, text: error instanceof Error ? error.message : String(error) })
		} finally {
			setPending(false)
		}
	}

	const selectScope = (ref: string, ns: string, preferredKind?: 'kv' | 'blob') => {
		setReference(ref)
		setNamespace(ns)
		setShowAddScope(false)
		const nextKind = preferredKind ?? kind
		if (preferredKind) setKind(preferredKind)
		clear()
		if (readable) {
			void perform('list', { overrideRef: ref, overrideNamespace: ns, overrideKind: nextKind })
		}
	}

	const selectedLabel = reference ? (labelByReference.get(reference) ?? reference) : null

	return (
		<Paper withBorder p="md" radius="md" miw={0}>
			<Stack gap="sm">
				<Group justify="space-between" gap="xs" wrap="wrap">
					<Group gap="xs" wrap="wrap">
						<Text fw={700} size="sm">
							{isEn ? 'Vault Usage & Credentials' : '使用中的 Vault 凭据'}
						</Text>
						<Badge variant="light" color="gray" size="xs">
							{isEn
								? `${scopes.length} ${scopes.length === 1 ? 'scope' : 'scopes'}`
								: `${scopes.length} 个作用域`}
						</Badge>
						{totals.hasCounts && (
							<Badge variant="outline" color="gray" size="xs">
								KV {totals.kv} · Blob {totals.blobs}
							</Badge>
						)}
					</Group>
					<Button
						size="compact-xs"
						variant={showAddScope ? 'light' : 'default'}
						onClick={() => setShowAddScope((v) => !v)}
					>
						{showAddScope ? (isEn ? 'Done' : '收起选择') : isEn ? '+ Other plugin' : '+ 其他插件'}
					</Button>
				</Group>

				{/* Active / non-empty Vault scopes only */}
				{scopesQuery.isPending ? (
					<Text size="xs" c="dimmed">
						{isEn ? 'Scanning Vault usage…' : '正在统计 Vault 使用情况…'}
					</Text>
				) : scopes.length === 0 ? (
					<Text size="xs" c="dimmed">
						{readable
							? isEn
								? 'No plugins currently store Vault data. Use "+ Other plugin" to pre-provision a credential.'
								: '当前没有插件使用或存储 Vault 数据。如需预先写入凭据，可点击右上角「+ 其他插件」。'
							: isEn
								? 'No runtime Vault usage observed yet. Unlock Vault to inspect stored scopes and item counts.'
								: '暂未检测到运行时 Vault 访问。解锁 Vault 后可查看已存储的作用域和条数。'}
					</Text>
				) : (
					<Stack
						gap={4}
						role="list"
						aria-label={isEn ? 'Vault scopes in use' : '使用中的 Vault 作用域'}
					>
						{scopes.map((item) => {
							const itemRef = formatPluginNodeReference(item.owner)
							const itemNs = item.namespace ?? ''
							const itemLabel = labelByReference.get(itemRef) ?? item.owner.definition.exportName
							const isSelected = reference === itemRef && namespace.trim() === itemNs
							const preferredKind: 'kv' | 'blob' =
								(item.kvCount ?? 0) === 0 && (item.blobCount ?? 0) > 0 ? 'blob' : 'kv'
							return (
								<div key={`${itemRef}::${itemNs}`} role="listitem">
									<button
										type="button"
										onClick={() => selectScope(itemRef, itemNs, preferredKind)}
										style={{
											display: 'flex',
											alignItems: 'center',
											justifyContent: 'space-between',
											gap: 8,
											width: '100%',
											padding: '7px 10px',
											borderRadius: 6,
											border: `1px solid ${isSelected ? 'var(--plx-selected-border)' : 'var(--plx-border)'}`,
											background: isSelected ? 'var(--plx-selected-bg)' : 'var(--plx-raised)',
											color: 'inherit',
											font: 'inherit',
											textAlign: 'start',
											cursor: 'pointer',
										}}
									>
										<Group gap={6} wrap="nowrap" style={{ minWidth: 0, flex: 1 }}>
											<Text size="xs" fw={650} truncate>
												{itemLabel}
											</Text>
											{item.namespace ? (
												<Badge size="xs" variant="light" color="indigo" style={{ flexShrink: 0 }}>
													{item.namespace}
												</Badge>
											) : (
												<Text size="xs" c="dimmed" style={{ flexShrink: 0 }}>
													{isEn ? 'default' : '默认'}
												</Text>
											)}
										</Group>
										<Group gap={4} wrap="nowrap" style={{ flexShrink: 0 }}>
											<Badge
												size="xs"
												variant={item.kvCount ? 'light' : 'outline'}
												color={item.kvCount ? 'blue' : 'gray'}
												title={
													item.kvCount === null
														? isEn
															? 'Unlock Vault to read KV count'
															: '解锁 Vault 后显示 KV 条数'
														: undefined
												}
											>
												KV {item.kvCount === null ? '?' : item.kvCount}
											</Badge>
											<Badge
												size="xs"
												variant={item.blobCount ? 'light' : 'outline'}
												color={item.blobCount ? 'teal' : 'gray'}
												title={
													item.blobCount === null
														? isEn
															? 'Unlock Vault to read Blob count'
															: '解锁 Vault 后显示 Blob 条数'
														: undefined
												}
											>
												Blob {item.blobCount === null ? '?' : item.blobCount}
											</Badge>
										</Group>
									</button>
								</div>
							)
						})}
					</Stack>
				)}

				{/* Optional picker for pre-provisioning any other plugin */}
				{showAddScope && (
					<Paper withBorder p="xs" radius="sm" style={{ background: 'var(--plx-raised)' }}>
						<Stack gap="xs">
							<Group justify="space-between" gap="xs">
								<Text size="xs" fw={600} c="dimmed">
									{isEn ? 'Select or enter another plugin scope' : '选择或输入其他插件作用域'}
								</Text>
								{plugins.length > 0 && (
									<Button
										size="compact-xs"
										variant="subtle"
										color="gray"
										onClick={() => setManualMode((v) => !v)}
									>
										{manualMode
											? isEn
												? 'Pick from list'
												: '从列表选择'
											: isEn
												? 'Raw reference'
												: '手动输入引用'}
									</Button>
								)}
							</Group>
							{plugins.length > 0 && !manualMode ? (
								<Select
									size="xs"
									placeholder={isEn ? 'Search any registered plugin…' : '搜索任意已注册插件…'}
									searchable
									clearable
									nothingFoundMessage={isEn ? 'No matching plugins' : '未找到匹配插件'}
									data={pluginOptions}
									value={reference || null}
									disabled={pending}
									onChange={(next) => {
										const nextRef = next ?? ''
										setReference(nextRef)
										clear()
										if (nextRef && readable) {
											void perform('list', { overrideRef: nextRef })
										}
									}}
								/>
							) : (
								<TextInput
									size="xs"
									placeholder="package:@example/bots::Bot"
									value={reference}
									disabled={pending}
									onChange={(event) => {
										setReference(event.currentTarget.value)
										clear()
									}}
									styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
								/>
							)}
							<TextInput
								size="xs"
								placeholder={
									isEn ? 'Optional namespace (blank = default)' : '可选命名空间（留空为默认）'
								}
								value={namespace}
								disabled={pending}
								onChange={(event) => {
									setNamespace(event.currentTarget.value)
									clear()
								}}
							/>
						</Stack>
					</Paper>
				)}

				{/* Selected scope key inspector & writer */}
				{reference.trim() && (
					<Paper withBorder p="sm" radius="sm">
						<Stack gap="xs">
							<Group justify="space-between" gap="xs" wrap="wrap">
								<Group gap={6} wrap="wrap" style={{ minWidth: 0 }}>
									<Text size="xs" fw={700} truncate>
										{selectedLabel}
									</Text>
									{namespace.trim() && (
										<Badge size="xs" variant="light" color="indigo">
											{namespace.trim()}
										</Badge>
									)}
								</Group>
								<Group gap={6} wrap="nowrap">
									<SegmentedControl
										size="xs"
										aria-label={isEn ? 'Credential type' : '凭据类型'}
										data={[
											{ value: 'kv', label: 'KV' },
											{ value: 'blob', label: 'Blob' },
										]}
										value={kind}
										disabled={pending}
										onChange={(next) => {
											const nextKind = next === 'blob' ? 'blob' : 'kv'
											setKind(nextKind)
											clear()
											if (reference.trim() && readable) {
												void perform('list', { overrideKind: nextKind })
											}
										}}
									/>
									<Button
										size="compact-xs"
										variant="light"
										loading={pending}
										disabled={!readable || pending}
										onClick={() => void perform('list')}
									>
										{isEn ? 'Query' : '查询'}
									</Button>
								</Group>
							</Group>

							{!readable && (
								<Text size="xs" c="dimmed">
									{isEn
										? 'Unlock Vault above to inspect or edit credentials in this scope.'
										: '请先在上方解锁 Vault，以查看或修改该作用域下的凭据。'}
								</Text>
							)}

							{page &&
								(page.length > 0 ? (
									<Stack gap={4} role="list" aria-label={isEn ? 'Credential keys' : '凭据名称'}>
										{page.map((name) => {
											const selected = key === name
											return (
												<Group
													key={name}
													role="listitem"
													justify="space-between"
													gap="xs"
													px={8}
													py={4}
													style={{
														borderRadius: 6,
														border: '1px solid var(--plx-border)',
														background: selected ? 'var(--plx-selected-bg)' : undefined,
													}}
												>
													<Text
														size="xs"
														ff="monospace"
														style={{
															cursor: 'pointer',
															flex: 1,
															minWidth: 0,
															overflowWrap: 'anywhere',
														}}
														onClick={() => {
															setKey(name)
															setConfirmDelete(false)
														}}
													>
														{name}
													</Text>
													{writable && (
														<Tooltip
															label={isEn ? 'Select for update/delete' : '填入表单编辑或删除'}
														>
															<ActionIcon
																size="xs"
																variant="subtle"
																color={selected ? 'blue' : 'gray'}
																aria-label={isEn ? `Select ${name}` : `选择 ${name}`}
																onClick={() => {
																	setKey(name)
																	setConfirmDelete(false)
																}}
															>
																✎
															</ActionIcon>
														</Tooltip>
													)}
												</Group>
											)
										})}
										{page.length === PAGE_SIZE && (
											<Button
												size="compact-xs"
												variant="default"
												disabled={pending}
												onClick={() => void perform('list', { after: page.at(-1) })}
											>
												{isEn ? 'Next page' : '下一页'}
											</Button>
										)}
									</Stack>
								) : (
									<Text size="xs" c="dimmed">
										{isEn
											? `No ${kind.toUpperCase()} credentials in this scope.`
											: `该作用域下暂无 ${kind.toUpperCase()} 凭据。`}
									</Text>
								))}

							{writable && (
								<Stack gap="xs" pt={4} style={{ borderTop: '1px solid var(--plx-border)' }}>
									<Group justify="space-between" gap="xs">
										<Text size="xs" fw={650}>
											{isEn ? 'Write or delete credential' : '写入或删除凭据'}
										</Text>
										{kind === 'kv' && (
											<SegmentedControl
												size="xs"
												value={kvMode}
												onChange={(next) => setKvMode(next === 'json' ? 'json' : 'text')}
												data={[
													{ value: 'text', label: isEn ? 'Plain text' : '纯文本' },
													{ value: 'json', label: 'JSON' },
												]}
											/>
										)}
									</Group>
									<TextInput
										size="xs"
										label={isEn ? 'Credential key' : '凭据名称'}
										placeholder={isEn ? 'e.g. apiToken' : '例如 apiToken'}
										value={key}
										disabled={pending}
										onChange={(event) => {
											setKey(event.currentTarget.value)
											setConfirmDelete(false)
										}}
										styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
									/>
									{kind === 'kv' ? (
										kvMode === 'text' ? (
											<PasswordInput
												size="xs"
												label={isEn ? 'Secret value (string)' : '新凭据值（纯文本）'}
												placeholder={
													isEn
														? 'Paste token or password directly…'
														: '直接粘贴密钥或密码，无需引号…'
												}
												value={value}
												disabled={pending}
												onChange={(event) => setValue(event.currentTarget.value)}
											/>
										) : (
											<Textarea
												size="xs"
												label={isEn ? 'Secret value (JSON)' : '新凭据（JSON）'}
												placeholder='{"token": "..."}'
												minRows={2}
												autosize
												value={value}
												disabled={pending}
												onChange={(event) => setValue(event.currentTarget.value)}
												styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
											/>
										)
									) : (
										<FileInput
											size="xs"
											label={isEn ? 'Credential file (≤ 16 MiB)' : '新凭据文件'}
											value={file}
											disabled={pending}
											clearable
											onChange={setFile}
										/>
									)}
									<Group gap="xs" wrap="wrap">
										<Button
											size="xs"
											loading={pending}
											disabled={
												!reference.trim() ||
												!key.trim() ||
												pending ||
												(kind === 'kv' ? !value : !file)
											}
											onClick={() => void perform('set')}
										>
											{isEn ? 'Save credential' : '写入凭据'}
										</Button>
										{!confirmDelete ? (
											<Button
												size="xs"
												variant="light"
												color="red"
												disabled={!reference.trim() || !key.trim() || pending}
												onClick={() => setConfirmDelete(true)}
											>
												{isEn ? 'Delete key' : '删除此名称的凭据'}
											</Button>
										) : (
											<Group gap={6}>
												<Button
													size="xs"
													color="red"
													loading={pending}
													onClick={() => void perform('delete')}
												>
													{isEn ? `Confirm delete "${key.trim()}"` : `确认删除「${key.trim()}」`}
												</Button>
												<Button
													size="xs"
													variant="subtle"
													color="gray"
													disabled={pending}
													onClick={() => setConfirmDelete(false)}
												>
													{isEn ? 'Cancel' : '取消'}
												</Button>
											</Group>
										)}
									</Group>
								</Stack>
							)}
						</Stack>
					</Paper>
				)}

				{message &&
					(message.error ? (
						<Alert color="red" role="alert">
							{message.text}
						</Alert>
					) : (
						<Alert color="teal" role="status" variant="light">
							{message.text}
						</Alert>
					))}
			</Stack>
		</Paper>
	)
}
