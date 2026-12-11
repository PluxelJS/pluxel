import type { RpcTarget } from 'capnweb'
import { workbench, type WorkbenchDefinition, type WorkbenchView } from '@pluxel/workbench'

export const VaultWorkbench: WorkbenchDefinition<{
	readonly overview: WorkbenchView<RpcTarget>
}> = workbench.define(import.meta.url, {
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
})
