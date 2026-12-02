import {
	Alert,
	Badge,
	Button,
	CopyButton,
	FileInput,
	Group,
	Paper,
	PasswordInput,
	SegmentedControl,
	Stack,
	Text,
	Textarea,
	TextInput,
} from '@mantine/core'
import { formatPluginNodeReference, parsePluginNodeReference } from '@pluxel/core'
import type { VaultAdminState, VaultKeyPair } from '@pluxel/core/vault'
import { useState } from 'react'
import { VAULT_PROVISION_BYTES, type RuntimeSecurityClient } from '../../../management/web/security'

export function DeployKeyPanel({
	vault,
	recipients,
	dirty,
	busy,
	keyPair,
	onChange,
	onGenerate,
	onSave,
	onAppend,
	onDismiss,
}: {
	vault: VaultAdminState
	recipients: string
	dirty: boolean
	busy: 'unlock' | 'generate' | 'recipients' | null
	keyPair: VaultKeyPair | null
	onChange(value: string): void
	onGenerate(): void
	onSave(): void
	onAppend(): void
	onDismiss(): void
}) {
	const editable = vault.writable && vault.unlocked
	return (
		<Paper withBorder p="sm" radius="sm" miw={0}>
			<Stack gap="sm">
				<Group>
					<Text fw={700}>部署密钥</Text>
					<Badge color={vault.deploy.identityPresent ? 'green' : 'gray'} variant="light">
						{vault.deploy.env}
					</Badge>
				</Group>
				<Textarea
					label="部署接收者公钥"
					description="每行一条 age 公钥"
					minRows={3}
					maxRows={6}
					autosize
					disabled={!editable || busy !== null}
					value={recipients}
					onChange={(event) => onChange(event.currentTarget.value)}
					placeholder="age1..."
					styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
				/>
				<Group gap="xs">
					<Button
						variant="light"
						size="xs"
						disabled={busy !== null}
						loading={busy === 'generate'}
						onClick={onGenerate}
					>
						生成部署密钥
					</Button>
					<Button
						size="xs"
						disabled={!editable || !dirty || busy !== null}
						loading={busy === 'recipients'}
						onClick={onSave}
					>
						保存接收者
					</Button>
				</Group>
				{keyPair && (
					<Stack gap="xs">
						<TextInput label="新部署公钥" value={keyPair.publicKey} readOnly />
						<TextInput label="部署环境变量" value={keyPair.envName} readOnly />
						<PasswordInput label="新部署私钥" value={keyPair.privateKey} readOnly />
						<Text size="xs" c="dimmed">
							离开此页前，将私钥保存到密钥管理系统。关闭后只能重新生成密钥。
						</Text>
						<Group gap="xs">
							<CopyButton value={keyPair.privateKey}>
								{({ copied, copy }) => (
									<Button size="xs" variant="light" onClick={copy}>
										{copied ? '已复制' : '复制私钥'}
									</Button>
								)}
							</CopyButton>
							{editable && (
								<Button size="xs" variant="default" disabled={busy !== null} onClick={onAppend}>
									将公钥加入接收者
								</Button>
							)}
							<Button size="xs" variant="subtle" onClick={onDismiss}>
								关闭密钥
							</Button>
						</Group>
					</Stack>
				)}
			</Stack>
		</Paper>
	)
}

const PAGE_SIZE = 25

export function ScopedVaultPanel({
	vault,
	api,
}: {
	vault: VaultAdminState
	api: RuntimeSecurityClient['vault']
}) {
	const [reference, setReference] = useState('')
	const [namespace, setNamespace] = useState('')
	const [kind, setKind] = useState<'kv' | 'blob'>('kv')
	const [page, setPage] = useState<readonly string[]>()
	const [pending, setPending] = useState(false)
	const [message, setMessage] = useState<{ error?: true; text: string }>()
	const [key, setKey] = useState('')
	const [value, setValue] = useState('')
	const [file, setFile] = useState<File | null>(null)
	const readable = vault.unlocked || vault.backend === 'bindings'
	const writable = vault.writable && vault.unlocked
	function scope() {
		const ref = reference.trim()
		const owner = parsePluginNodeReference(ref)
		if (formatPluginNodeReference(owner) !== ref) throw new TypeError('请输入规范的插件节点引用。')
		return { owner, ...(namespace ? { namespace } : {}) }
	}
	function clear() {
		setPage(undefined)
		setMessage(undefined)
		setValue('')
		setFile(null)
	}
	async function perform(action: 'list' | 'set' | 'delete', after?: string) {
		setPending(true)
		setMessage(undefined)
		try {
			const selected = scope()
			if (action === 'list') {
				const result = await api.metadata(
					{ ...selected, ...(kind === 'kv' ? { kv: true } : { blobs: true }) },
					{ limit: PAGE_SIZE, ...(after === undefined ? {} : { after }) },
				)
				setPage(result.kv?.map((record) => record.key) ?? result.blobs ?? [])
				return
			}
			const destination = { ...selected, key, kind }
			if (action === 'delete') await api.provision({ ...destination, action })
			else if (kind === 'kv') {
				let json: unknown
				try {
					json = JSON.parse(value)
				} catch {
					throw new TypeError('请输入有效的 JSON 值。')
				}
				await api.provision({ ...destination, kind, action, value: json })
			} else {
				if (!file || file.size > VAULT_PROVISION_BYTES)
					throw new TypeError('请选择 16 MiB 以内的文件。')
				const bytes = new Uint8Array(await file.arrayBuffer())
				try {
					await api.provision({ ...destination, kind, action, bytes })
				} finally {
					bytes.fill(0)
				}
			}
			clear()
			setMessage({ text: action === 'delete' ? '已处理删除。' : '凭据已保存。' })
		} catch (error) {
			setMessage({ error: true, text: error instanceof Error ? error.message : String(error) })
		} finally {
			setPending(false)
		}
	}

	return (
		<Paper withBorder p="sm" radius="sm" miw={0}>
			<Stack gap="sm">
				<Text fw={700}>凭据清单</Text>
				<TextInput
					label="插件节点引用"
					placeholder="package:@example/bots::Bot"
					value={reference}
					disabled={pending}
					onChange={(event) => {
						setReference(event.currentTarget.value)
						clear()
					}}
				/>
				<TextInput
					label="命名空间（可选）"
					value={namespace}
					disabled={pending}
					onChange={(event) => {
						setNamespace(event.currentTarget.value)
						clear()
					}}
				/>
				<Group>
					<SegmentedControl
						aria-label="凭据类型"
						data={[
							{ value: 'kv', label: 'KV' },
							{ value: 'blob', label: 'Blob' },
						]}
						value={kind}
						disabled={pending}
						onChange={(next) => {
							setKind(next === 'blob' ? 'blob' : 'kv')
							clear()
						}}
					/>
					<Button
						size="xs"
						variant="light"
						disabled={!readable || !reference.trim() || pending}
						onClick={() => void perform('list')}
					>
						查询名称
					</Button>
					{page?.length === PAGE_SIZE && (
						<Button
							size="xs"
							variant="default"
							disabled={pending}
							onClick={() => void perform('list', page.at(-1))}
						>
							下一页
						</Button>
					)}
				</Group>
				{page &&
					(page.length > 0 ? (
						<ul aria-label="凭据名称" style={{ margin: 0, overflowWrap: 'anywhere' }}>
							{page.map((name) => (
								<li key={name}>{name}</li>
							))}
						</ul>
					) : (
						<Text size="sm" c="dimmed">
							这一页没有凭据。
						</Text>
					))}
				{writable && (
					<Stack gap="xs">
						<TextInput
							label="凭据名称"
							value={key}
							disabled={pending}
							onChange={(event) => setKey(event.currentTarget.value)}
						/>
						{kind === 'kv' ? (
							<PasswordInput
								label="新凭据（JSON）"
								value={value}
								disabled={pending}
								onChange={(event) => setValue(event.currentTarget.value)}
							/>
						) : (
							<FileInput
								label="新凭据文件"
								value={file}
								disabled={pending}
								clearable
								onChange={setFile}
							/>
						)}
						<Group gap="xs">
							<Button
								size="xs"
								disabled={
									!reference.trim() || !key || pending || (kind === 'kv' ? !value.trim() : !file)
								}
								onClick={() => void perform('set')}
							>
								写入凭据
							</Button>
							<Button
								size="xs"
								variant="light"
								color="red"
								disabled={!reference.trim() || !key || pending}
								onClick={() => void perform('delete')}
							>
								删除此名称的凭据
							</Button>
						</Group>
					</Stack>
				)}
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
			</Stack>
		</Paper>
	)
}
