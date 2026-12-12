import {
	ActionIcon,
	Alert,
	Badge,
	Button,
	CopyButton,
	FileInput,
	Group,
	Loader,
	Paper,
	PasswordInput,
	SegmentedControl,
	Select,
	Stack,
	Tabs,
	Text,
	Textarea,
	TextInput,
	Tooltip,
} from '@mantine/core'
import { formatPluginNodeReference, parsePluginNodeReference } from '@pluxel/core'
import type { VaultAdminState, VaultKeyPair, VaultScope, VaultScopeUsage } from '@pluxel/core/vault'
import type { WorkbenchQueryResult } from '@pluxel/workbench/react'
import { useMemo, useState, type ReactElement } from 'react'
import { VAULT_PROVISION_BYTES, type RuntimeSecurityClient } from '../../../management/web/security'
import type { VaultUiLocale } from './model.ts'
import type { VaultPluginOption } from './scope.ts'

export function DeployKeyPanel({
	vault,
	recipients,
	dirty,
	busy,
	keyPair,
	locale = 'zh-CN',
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
	locale?: VaultUiLocale
	onChange(value: string): void
	onGenerate(): void
	onSave(): void
	onAppend(): void
	onDismiss(): void
}): ReactElement {
	const isEn = locale === 'en'
	const editable = vault.writable && vault.unlocked
	const recipientCount = parseRecipientsCount(recipients)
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
						{isEn ? `${recipientCount} recipients` : `${recipientCount} 个接收者`}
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
					<Paper
						withBorder
						p="sm"
						radius="sm"
						style={{ background: 'var(--mantine-color-default-hover)' }}
					>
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

function parseRecipientsCount(input: string): number {
	return input
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean).length
}

export type VaultCredentialQueries = Readonly<{
	scopes: WorkbenchQueryResult<readonly VaultScopeUsage[]>
	plugins: WorkbenchQueryResult<readonly VaultPluginOption[]>
}>

export function VaultReadError({
	title,
	query,
	locale,
}: {
	title: string
	query: WorkbenchQueryResult<unknown>
	locale: VaultUiLocale
}): ReactElement {
	return (
		<Alert color="red" role="alert" title={title}>
			<Text size="sm">
				{query.error instanceof Error ? query.error.message : String(query.error)}
			</Text>
			<Button
				mt="xs"
				size="xs"
				variant="light"
				color="red"
				loading={query.isFetching}
				onClick={() => void query.refetch().catch((): void => {})}
			>
				{locale === 'en' ? 'Retry' : '重试'}
			</Button>
		</Alert>
	)
}

function ScopeLookupStatus({
	query,
	locale,
	loading,
	failed,
	empty,
}: {
	query: WorkbenchQueryResult<readonly unknown[]>
	locale: VaultUiLocale
	loading: string
	failed: string
	empty: string
}) {
	if (query.isPending)
		return (
			<Group gap="xs" role="status">
				<Loader size="xs" />
				<Text size="sm" c="dimmed">
					{loading}
				</Text>
			</Group>
		)
	if (query.status === 'error')
		return <VaultReadError title={failed} query={query} locale={locale} />
	if (query.data.length > 0) return null
	return (
		<Text size="sm" c="dimmed">
			{empty}
		</Text>
	)
}

const PAGE_SIZE = 25
const EMPTY_KEY = { text: '', fromMetadata: false }

export function ScopedVaultPanel({
	vault,
	api,
	queries,
	locale,
}: {
	vault: VaultAdminState
	api: RuntimeSecurityClient['vault']
	queries: VaultCredentialQueries
	locale: VaultUiLocale
}): ReactElement {
	const isEn = locale === 'en'
	const [source, setSource] = useState<'existing' | 'provision'>('existing')
	const [scopeId, setScopeId] = useState<string | null>(null)
	const [reference, setReference] = useState('')
	const [manualMode, setManualMode] = useState(false)
	const [namespace, setNamespace] = useState('')
	const [kind, setKind] = useState<'kv' | 'blob'>('kv')
	const [kvMode, setKvMode] = useState<'text' | 'json'>('text')
	const [page, setPage] = useState<readonly string[]>()
	const [pending, setPending] = useState(false)
	const [confirmDelete, setConfirmDelete] = useState(false)
	const [message, setMessage] = useState<{ error?: true; text: string }>()
	const [metadataError, setMetadataError] = useState<string>()
	const [keyInput, setKeyInput] = useState(EMPTY_KEY)
	const key = keyInput.fromMetadata ? keyInput.text : keyInput.text.trim()
	const [value, setValue] = useState('')
	const [file, setFile] = useState<File | null>(null)
	const readable = vault.unlocked || vault.backend === 'bindings'
	const writable = vault.writable && vault.unlocked

	const scopeOptions = useMemo(
		() =>
			(queries.scopes.data ?? []).map(
				({ owner, namespace: usageNamespace, kvCount, blobCount }) => {
					const node = formatPluginNodeReference(owner)
					return {
						value: JSON.stringify([node, usageNamespace ?? null]),
						label: `${node} · ${usageNamespace ?? (isEn ? 'Default namespace' : '默认命名空间')}`,
						scope: usageNamespace === undefined ? { owner } : { owner, namespace: usageNamespace },
						kvCount,
						blobCount,
					}
				},
			),
		[isEn, queries.scopes.data],
	)
	const pluginOptions = useMemo(
		() =>
			(queries.plugins.data ?? []).map((plugin) => {
				const state =
					plugin.lifecycleState === 'running'
						? isEn
							? 'running'
							: '运行中'
						: isEn
							? 'stopped'
							: '已停止'
				return {
					value: plugin.reference,
					label: `${plugin.label} (${state}) · ${plugin.reference}`,
				}
			}),
		[isEn, queries.plugins.data],
	)
	const selectedScope = scopeOptions.find((option) => option.value === scopeId)
	const hasScope = source === 'existing' ? selectedScope !== undefined : reference.trim() !== ''

	function selectedAddress(overrideRef?: string): VaultScope | undefined {
		if (source === 'existing') return selectedScope?.scope
		const ref = (overrideRef ?? reference).trim()
		const owner = parsePluginNodeReference(ref)
		if (formatPluginNodeReference(owner) !== ref)
			throw new TypeError(
				isEn ? 'Enter a canonical plugin node reference.' : '请输入规范的插件节点引用。',
			)
		const name = namespace.trim()
		return { owner, ...(name ? { namespace: name } : {}) }
	}

	function clear() {
		setPage(undefined)
		setMessage(undefined)
		setMetadataError(undefined)
		setConfirmDelete(false)
		setValue('')
		setFile(null)
	}

	function changeScope() {
		clear()
		setKeyInput(EMPTY_KEY)
	}

	async function loadKeys(scope: VaultScope, keyKind: 'kv' | 'blob', after?: string) {
		try {
			const result = await api.metadata(
				{ ...scope, ...(keyKind === 'kv' ? { kv: true } : { blobs: true }) },
				{ limit: PAGE_SIZE, ...(after === undefined ? {} : { after }) },
			)
			setPage(
				keyKind === 'kv' ? (result.kv ?? []).map((record) => record.key) : (result.blobs ?? []),
			)
		} catch (error) {
			setPage(undefined)
			setMetadataError(error instanceof Error ? error.message : String(error))
		}
	}

	async function perform(
		action: 'list' | 'set' | 'delete',
		options?: {
			after?: string
			scope?: VaultScope
			overrideRef?: string
			overrideKind?: 'kv' | 'blob'
		},
	) {
		if (pending || (action === 'list' ? !readable : !writable)) return
		setPending(true)
		setMessage(undefined)
		setMetadataError(undefined)
		setConfirmDelete(false)
		const targetKind = options?.overrideKind ?? kind
		try {
			const selected = options?.scope ?? selectedAddress(options?.overrideRef)
			if (!selected) return
			if (action === 'list') {
				await loadKeys(selected, targetKind, options?.after)
				return
			}
			const destination = { ...selected, key, kind: targetKind }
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
			setMessage({
				text:
					action === 'delete'
						? isEn
							? `Deleted credential "${key}".`
							: `已删除凭据「${key}」。`
						: isEn
							? `Saved credential "${key}".`
							: `已保存凭据「${key}」。`,
			})
			void queries.scopes.refetch().catch((): void => {})
			await loadKeys(selected, targetKind)
		} catch (error) {
			setMessage({ error: true, text: error instanceof Error ? error.message : String(error) })
		} finally {
			setPending(false)
		}
	}

	return (
		<Paper withBorder p="md" radius="md" miw={0}>
			<Stack gap="sm">
				<Text fw={700} size="sm">
					{isEn ? 'Scoped Credentials' : '凭据清单'}
				</Text>

				<Tabs
					value={source}
					keepMounted={false}
					onChange={(next) => {
						if (pending || (next !== 'existing' && next !== 'provision') || next === source) return
						setSource(next)
						changeScope()
						if (next === 'existing' && selectedScope) {
							void perform('list', { scope: selectedScope.scope })
						}
					}}
				>
					<Tabs.List>
						<Tabs.Tab value="existing" disabled={pending}>
							{isEn ? 'Existing' : '已有'}
						</Tabs.Tab>
						<Tabs.Tab value="provision" disabled={pending}>
							{isEn ? 'Pre-provision' : '预置凭据'}
						</Tabs.Tab>
					</Tabs.List>
					<Tabs.Panel value="existing" pt="sm">
						<Stack gap="xs">
							<ScopeLookupStatus
								query={queries.scopes}
								locale={locale}
								loading={isEn ? 'Loading Vault scopes…' : '正在读取 Vault 作用域…'}
								failed={isEn ? 'Failed to load Vault scopes' : '无法读取 Vault 作用域'}
								empty={isEn ? 'No Vault scopes reported.' : '当前暂无 Vault 作用域。'}
							/>
							{scopeOptions.length > 0 && (
								<Select
									label={isEn ? 'Existing scopes' : '已有作用域'}
									placeholder={
										isEn ? 'Search plugin nodes or namespaces…' : '搜索插件节点或命名空间…'
									}
									searchable
									clearable
									nothingFoundMessage={isEn ? 'No matching scopes' : '未找到匹配的作用域'}
									data={scopeOptions}
									value={scopeId}
									disabled={pending}
									onChange={(next) => {
										setScopeId(next)
										changeScope()
										const option = scopeOptions.find((item) => item.value === next)
										if (option) void perform('list', { scope: option.scope })
									}}
								/>
							)}
							{selectedScope && (
								<Text size="xs" c="dimmed">
									KV {selectedScope.kvCount ?? '—'} · Blob {selectedScope.blobCount ?? '—'}
								</Text>
							)}
						</Stack>
					</Tabs.Panel>
					<Tabs.Panel value="provision" pt="sm">
						<Stack gap="xs">
							<ScopeLookupStatus
								query={queries.plugins}
								locale={locale}
								loading={isEn ? 'Loading plugins…' : '正在读取插件目录…'}
								failed={isEn ? 'Failed to load plugins' : '无法读取插件目录'}
								empty={isEn ? 'No plugins in the catalog.' : '插件目录暂无节点。'}
							/>
							{pluginOptions.length > 0 && (
								<Group justify="flex-end">
									<Button
										size="compact-xs"
										variant="subtle"
										color="gray"
										disabled={pending}
										onClick={() => setManualMode((current) => !current)}
									>
										{manualMode
											? isEn
												? 'Pick from plugins'
												: '从插件列表选择'
											: isEn
												? 'Enter raw ref'
												: '手动输入引用'}
									</Button>
								</Group>
							)}
							{pluginOptions.length > 0 && !manualMode ? (
								<Select
									label={isEn ? 'Target plugin' : '目标插件'}
									placeholder={isEn ? 'Search and select a plugin…' : '搜索并选择插件…'}
									searchable
									clearable
									nothingFoundMessage={isEn ? 'No matching plugins' : '未找到匹配插件'}
									data={pluginOptions}
									value={reference || null}
									disabled={pending}
									onChange={(next) => {
										setReference(next ?? '')
										changeScope()
										if (next) void perform('list', { overrideRef: next })
									}}
								/>
							) : (
								<TextInput
									label={isEn ? 'Plugin node reference' : '插件节点引用'}
									placeholder="package:@example/bots::Bot"
									value={reference}
									disabled={pending}
									onChange={(event) => {
										setReference(event.currentTarget.value)
										changeScope()
									}}
									styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
								/>
							)}
							<TextInput
								size="xs"
								label={isEn ? 'Namespace (optional)' : '命名空间（可选）'}
								placeholder={isEn ? 'Default scope when empty' : '留空使用插件默认命名空间'}
								value={namespace}
								disabled={pending}
								onChange={(event) => {
									setNamespace(event.currentTarget.value)
									changeScope()
								}}
							/>
						</Stack>
					</Tabs.Panel>
				</Tabs>

				{hasScope && !readable && (
					<Text size="xs" c="dimmed">
						{isEn ? 'Unlock Vault to query credentials.' : '解锁 Vault 后可查询凭据。'}
					</Text>
				)}

				<Group gap="xs" wrap="wrap">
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
							changeScope()
							if (hasScope) void perform('list', { overrideKind: nextKind })
						}}
					/>
					<Button
						size="xs"
						variant="light"
						loading={pending}
						disabled={!readable || !hasScope || pending}
						onClick={() => void perform('list')}
					>
						{isEn ? 'Query keys' : '查询名称'}
					</Button>
					{hasScope && page?.length === PAGE_SIZE && (
						<Button
							size="xs"
							variant="default"
							disabled={pending}
							onClick={() => void perform('list', { after: page.at(-1) })}
						>
							{isEn ? 'Next page' : '下一页'}
						</Button>
					)}
				</Group>

				{hasScope &&
					page &&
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
											border: '1px solid var(--mantine-color-default-border)',
											background: selected ? 'var(--mantine-primary-color-light)' : undefined,
										}}
									>
										<Text
											size="xs"
											ff="monospace"
											style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}
										>
											{name}
										</Text>
										{writable && (
											<Tooltip label={isEn ? 'Select for update/delete' : '填入表单编辑或删除'}>
												<ActionIcon
													size="xs"
													variant="subtle"
													color={selected ? 'blue' : 'gray'}
													disabled={pending}
													aria-label={isEn ? `Select ${name}` : `选择 ${name}`}
													onClick={() => {
														setKeyInput({ text: name, fromMetadata: true })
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
						</Stack>
					) : (
						<Text size="xs" c="dimmed">
							{isEn ? 'No credentials found in this scope.' : '当前作用域下暂无凭据。'}
						</Text>
					))}

				{hasScope && writable && (
					<Paper withBorder p="sm" radius="sm">
						<Stack gap="xs">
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
								value={keyInput.text}
								disabled={pending}
								onChange={(event) => {
									setKeyInput({ text: event.currentTarget.value, fromMetadata: false })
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
											isEn ? 'Paste token or password directly…' : '直接粘贴密钥或密码，无需引号…'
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
									disabled={!key || pending || (kind === 'kv' ? !value : !file)}
									onClick={() => void perform('set')}
								>
									{isEn ? 'Save credential' : '写入凭据'}
								</Button>
								{!confirmDelete ? (
									<Button
										size="xs"
										variant="light"
										color="red"
										disabled={!key || pending}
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
											disabled={pending}
											onClick={() => void perform('delete')}
										>
											{isEn ? `Confirm delete "${key}"` : `确认删除「${key}」`}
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
					</Paper>
				)}

				{metadataError && (
					<Alert
						color="red"
						role="alert"
						title={isEn ? 'Failed to load credential keys' : '无法读取凭据名称'}
					>
						{metadataError}
					</Alert>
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
