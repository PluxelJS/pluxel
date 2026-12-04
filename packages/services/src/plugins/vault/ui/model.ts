import type { VaultAdminState } from '@pluxel/core/vault'

export function labelForVaultState(vault: VaultAdminState): string {
	if (vault.backend === 'bindings') return '部署绑定（只读）'
	if (vault.backend === 'sealed')
		return vault.unlocked ? '已解锁的发布包（只读）' : '发布包待解锁（只读）'
	if (vault.unlocked) return '加密 Vault 已解锁'
	return vault.present ? '加密 Vault 待解锁' : '加密 Vault 尚未初始化'
}

export function labelForUnlockSource(source: VaultAdminState['unlockedBy']): string {
	if (source === 'host') return '宿主密钥'
	if (source === 'deploy') return '部署密钥'
	return '—'
}

export function parseRecipientsDraft(input: string): string[] {
	return [
		...new Set(
			input
				.split('\n')
				.map((line) => line.trim())
				.filter(Boolean),
		),
	]
}
