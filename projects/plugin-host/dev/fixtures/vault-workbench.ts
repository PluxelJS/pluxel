import { BasePlugin, Plugin } from '@pluxel/core'
import { sealVault } from '@pluxel/core/vault'
import { plugin, defineHostApplication } from '@pluxel/host'
import { VaultAdminPlugin } from '@pluxel/services/plugins'
import { servicesPreset } from '@pluxel/services/preset'

const namespace = 'existing-namespace'
const key = 'existing-browser-credential'
const value = 'fixture-only'

@Plugin({ displayName: 'Existing Vault Consumer' })
export class ExistingVaultConsumer extends BasePlugin {
	protected override async init() {
		await this.ctx.vault.kv({ namespace }).set(key, value)
	}
}

@Plugin({ displayName: 'New Vault Consumer' })
export class NewVaultConsumer extends BasePlugin {}

export default defineHostApplication(async (startup) => {
	const readonlyRecipient = startup.bindings.readonlyRecipient
	const readOnly = typeof readonlyRecipient === 'string'
	return {
		plugins: [
			plugin(VaultAdminPlugin, { autoStart: true }),
			plugin(ExistingVaultConsumer, { autoStart: !readOnly }),
			plugin(NewVaultConsumer),
		],
		coreConfig: {
			vault: readOnly
				? {
						backend: 'sealed',
						ciphertext: await sealVault(
							[
								{
									owner: ExistingVaultConsumer.nodeAddress(),
									kind: 'kv',
									key,
									revision: 1,
									value,
								},
							],
							[readonlyRecipient],
						),
					}
				: { backend: 'encrypted' },
		},
		services: await servicesPreset(startup),
	}
})
