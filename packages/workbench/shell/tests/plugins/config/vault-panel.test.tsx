// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import type { VaultAdminState } from '@pluxel/core/vault'
import type { RuntimeSecurityClient } from '@pluxel/services/management/client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { VaultPanel } from '../../../../../services/src/plugins/vault/ui/overview'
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

it('loads recipients when unlock becomes observable, masks the new identity, and disables writes on sealed Vaults', async () => {
	const container = document.body.appendChild(document.createElement('div'))
	const root = createRoot(container)
	const unlocked: VaultAdminState = {
		...vault,
		unlocked: true,
		deploy: { ...vault.deploy, recipients: ['age1existing'] },
	}
	const api: RuntimeSecurityClient['vault'] = {
		scopes: vi.fn(async () => []),
		unlock: vi.fn(async () => unlocked),
		metadata: vi.fn(),
		ensureHostKey: vi.fn(),
		generateDeployKey: vi.fn(async () => ({
			privateKey: 'AGE-SECRET-example',
			publicKey: 'age1new',
			envName: 'DEPLOY_KEY',
		})),
		setDeployRecipients: vi.fn(async () => unlocked),
		rotateDataKey: vi.fn(),
		rotateHostKey: vi.fn(),
		provision: vi.fn(),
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
