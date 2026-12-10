// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import type { VaultAdminState } from '@pluxel/core/vault'
import type { RuntimeSecurityClient } from '@pluxel/services/management/client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { VaultPanel } from '../../../../../services/src/plugins/vault/ui/overview'
import type { VaultCredentialQueries } from '../../../../../services/src/plugins/vault/ui/panels'
import { prepareReactDom } from '../../fixtures/react-dom'

const vault: VaultAdminState = {
	backend: 'encrypted',
	writable: true,
	present: true,
	unlocked: false,
	unlockedBy: null,
	hostIdentityPresent: false,
	deploy: { env: 'DEPLOY_KEY', identityPresent: false, recipients: [] },
}

beforeEach(() => {
	prepareReactDom()
	Object.defineProperty(document, 'fonts', { value: new EventTarget(), configurable: true })
})
afterEach(() => {
	Reflect.deleteProperty(document, 'fonts')
	document.body.replaceChildren()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

function createVaultApi(): RuntimeSecurityClient['vault'] {
	return {
		scopes: vi.fn(async () => []),
		unlock: vi.fn(),
		metadata: vi.fn(),
		ensureHostKey: vi.fn(),
		generateVaultDeployKey: vi.fn(),
		setDeployRecipients: vi.fn(),
		rotateDataKey: vi.fn(),
		rotateHostKey: vi.fn(),
		provision: vi.fn(),
	}
}

it('loads recipients when unlock becomes observable, masks the new identity, and disables writes on sealed Vaults', async () => {
	const container = document.body.appendChild(document.createElement('div'))
	const root = createRoot(container)
	const unlocked: VaultAdminState = {
		...vault,
		unlocked: true,
		deploy: { ...vault.deploy, recipients: ['age1existing'] },
	}
	const api = {
		...createVaultApi(),
		unlock: vi.fn(async () => unlocked),
		generateVaultDeployKey: vi.fn(async () => ({
			privateKey: 'AGE-SECRET-example',
			publicKey: 'age1new',
			envName: 'DEPLOY_KEY',
		})),
		setDeployRecipients: vi.fn(async () => unlocked),
	}
	const render = (state: VaultAdminState) =>
		root.render(
			<MantineProvider env="test">
				<VaultPanel vault={state} api={api} refresh={async () => render(unlocked)} />
			</MantineProvider>,
		)
	const button = (text: string) =>
		[...container.querySelectorAll('button')].find((item) => item.textContent === text)!
	try {
		await act(async () => render(vault))
		const recipients = () => container.querySelector('textarea')!
		expect(recipients().disabled).toBe(true)
		await act(async () => button('解锁 Vault').click())
		expect(recipients().value).toBe('age1existing')
		expect(button('保存接收者').disabled).toBe(true)
		await act(async () => button('生成部署密钥').click())
		expect(container.querySelector<HTMLInputElement>('input[value="age1new"]')).not.toBeNull()
		expect(
			container.querySelector<HTMLInputElement>('input[value="AGE-SECRET-example"]')?.type,
		).toBe('password')
		await act(async () => button('将公钥加入接收者').click())
		expect(recipients().value).toBe('age1existing\nage1new')
		await act(async () => button('保存接收者').click())
		expect(api.setDeployRecipients).toHaveBeenCalledExactlyOnceWith(['age1existing', 'age1new'])
		await act(async () => render({ ...unlocked, backend: 'sealed', writable: false }))
		expect(recipients().disabled).toBe(true)
		expect(button('保存接收者').disabled).toBe(true)
	} finally {
		await act(async () => root.unmount())
	}
})

it('shows a scope lookup failure and only shows the empty state after a successful lookup', async () => {
	const container = document.body.appendChild(document.createElement('div'))
	const root = createRoot(container)
	const api = createVaultApi()
	const refetch = vi.fn(async () => [])
	const empty = {
		status: 'success',
		data: [],
		error: null,
		isPending: false,
		isFetching: false,
		isStale: false,
		refetch,
		invalidate: vi.fn(),
	} as const
	const refresh = vi.fn(async (): Promise<void> => {})
	const render = (scopes: VaultCredentialQueries['scopes']) =>
		root.render(
			<MantineProvider env="test">
				<VaultPanel
					vault={vault}
					api={api}
					refresh={refresh}
					credentials={{ scopes, plugins: empty }}
				/>
			</MantineProvider>,
		)

	try {
		await act(async () =>
			render({
				...empty,
				status: 'error',
				data: undefined,
				error: new Error('Scope lookup rejected'),
				isStale: true,
			}),
		)
		expect(container.querySelector('[role="alert"]')?.textContent).toContain(
			'Scope lookup rejected',
		)
		expect(container.textContent).not.toContain('当前暂无 Vault 作用域。')
		const retry = [...container.querySelectorAll('button')].find(
			({ textContent }) => textContent === '重试',
		)
		await act(async () => retry?.click())
		expect(refetch).toHaveBeenCalledOnce()

		await act(async () => render(empty))
		expect(container.querySelector('[role="alert"]')).toBeNull()
		expect(container.textContent).toContain('当前暂无 Vault 作用域。')
	} finally {
		await act(async () => root.unmount())
	}
})
