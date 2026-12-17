import { createTestHost } from '@pluxel/test'
import { elysia } from '@pluxel/services/elysia'
import { expect, it } from 'vitest'
import { RuntimeManagementTargetImpl } from '@pluxel/services/management/internal/test'
import { VaultAdminPlugin } from '@pluxel/services/plugins'
import { openWorkbenchEntry, readWorkbenchLayout } from '@pluxel/workbench/client'
import { WorkbenchHost } from '@pluxel/workbench/server'
import { RpcStub } from 'capnweb'
import { VaultWorkbench } from '../src/plugins/vault/workbench.ts'

it('withdraws and republishes the Vault View while host Vault management remains available', async () => {
	await using host = await createTestHost({
		workbench: true,
		services: [elysia()],
	})
	const target = VaultAdminPlugin.nodeAddress()
	const principal = { provider: 'local', subject: 'local' }
	const plugin = await host.start(VaultAdminPlugin)
	const management = new RuntimeManagementTargetImpl(plugin.ctx.root)
	const epoch = plugin.ctx.root.service(WorkbenchHost).createSession(principal, () => {})
	using session = new RpcStub(epoch.target)
	const layout = await readWorkbenchLayout(session, { target })
	const [entry] = layout.entries
	if (!entry) throw new Error('Missing Vault overview in the Workbench layout')
	expect(entry.descriptor).toMatchObject({ kind: 'view', key: 'overview' })
	const openFromLayout = () =>
		openWorkbenchEntry(session, entry, {
			layoutRevision: layout.revision,
			location: '/vault',
		})
	const result = await openFromLayout()
	if (result.ok === false) throw new Error(`Could not open Vault overview (${result.code})`)
	using _opened = result.handle
	expect(await management.securityOverviewDto()).toMatchObject({ vault: { enabled: true } })

	const openPublished = () =>
		host.workbench.open({
			target: VaultAdminPlugin,
			entry: VaultWorkbench.overview,
			principal,
			location: '/vault',
		})
	await host.stop(VaultAdminPlugin)
	expect(epoch.signal.aborted).toBe(true)
	await expect(openFromLayout()).rejects.toThrow('Workbench publication changed')
	await expect(openPublished()).rejects.toMatchObject({ code: 'target_unavailable' })
	expect(await management.securityOverviewDto()).toMatchObject({ vault: { enabled: true } })

	await host.start(VaultAdminPlugin)
	using reopened = await openPublished()
	expect(reopened.kind).toBe('view')
})

it('can run headless with only the built-in Vault capability', async () => {
	await using headless = await createTestHost()
	await headless.start(VaultAdminPlugin)
	expect(headless.isRunning(VaultAdminPlugin)).toBe(true)
})
