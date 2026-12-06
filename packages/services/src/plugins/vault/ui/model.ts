import type { VaultAdminState } from '@pluxel/core/vault'

export type VaultUiLocale = 'zh-CN' | 'en'

export function resolveVaultLocale(locale?: string | null): VaultUiLocale {
	return locale?.toLowerCase().startsWith('en') ? 'en' : 'zh-CN'
}

export function labelForVaultState(
	vault: VaultAdminState,
	locale: VaultUiLocale = 'zh-CN',
): string {
	const isEn = locale === 'en'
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

export function labelForUnlockSource(
	source: VaultAdminState['unlockedBy'],
	locale: VaultUiLocale = 'zh-CN',
): string {
	const isEn = locale === 'en'
	if (source === 'host') return isEn ? 'Host key' : '宿主密钥'
	if (source === 'deploy') return isEn ? 'Deploy key' : '部署密钥'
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
