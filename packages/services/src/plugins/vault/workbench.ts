import type { RpcTarget } from 'capnweb'
import { definePluginRef } from '@pluxel/core'
import { workbench, type WorkbenchDefinition, type WorkbenchView } from '@pluxel/workbench'
import type { VaultAdminPlugin } from './index.ts'

const VaultAdminRef = definePluginRef<VaultAdminPlugin>()

export const VaultWorkbench: WorkbenchDefinition<
	{
		readonly overview: WorkbenchView<RpcTarget>
	},
	VaultAdminPlugin
> = workbench.define({
	owner: VaultAdminRef,
	moduleUrl: import.meta.url,
	entries: {
		overview: workbench.view<RpcTarget>({
			renderer: './ui/overview.tsx',
			placement: {
				kind: 'route',
				path: '/vault',
				title: 'Vault',
				icon: 'shield-lock',
				navigation: { label: 'Vault' },
				order: 20,
			},
		}),
	},
})
