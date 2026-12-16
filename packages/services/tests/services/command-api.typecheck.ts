import type { RpcStub } from 'capnweb'
import { BasePlugin, definePluginRef } from '@pluxel/core'
import {
	createCommandClient,
	type CommandApiErrors,
	type CommandGatewayCatalogRpc,
	type CommandGatewayRpc,
} from '@pluxel/commands/capnweb'
import { Type } from '@pluxel/commands/typebox'
import { defineCommandApi, defineCommandSpec, definePluginCommands } from '@pluxel/commands/pluxel'
import { expectTypeOf } from 'vitest'

declare class Reports extends BasePlugin {}
const reportsRef = definePluginRef<Reports>()
const reportSpecs = {
	read: defineCommandSpec({
		description: 'Read a report.',
		input: Type.Object({ id: Type.String(), label: Type.Optional(Type.String()) }),
		output: Type.Object({ text: Type.String() }),
	}),
}
const commands = definePluginCommands(reportsRef, {
	reports: reportSpecs,
	ping: defineCommandSpec({
		description: 'Check report service availability.',
		input: Type.Object({ id: Type.String() }),
		output: Type.Object({ ok: Type.Boolean() }),
	}),
})
const api = defineCommandApi({
	admin: { docs: { reports: commands.reports } },
	ping: commands.ping,
})

declare const stub: RpcStub<CommandGatewayRpc>
declare const catalogStub: RpcStub<CommandGatewayCatalogRpc>

async function probe() {
	using rpc = createCommandClient<typeof api>(stub)
	using report = rpc.invoke('admin.docs.reports.read', { id: 'weekly' })
	expectTypeOf(await report.text).toEqualTypeOf<string>()
	expectTypeOf<CommandApiErrors<typeof api>['admin.docs.reports.read']>().toEqualTypeOf<never>()
	using copy = rpc.dup()
	await copy.invoke('admin.docs.reports.read', { id: 'weekly' })
	await rpc.invoke('ping', { id: 'weekly' })

	// @ts-expect-error Catalog is unavailable unless HasCatalog is enabled.
	void rpc.catalog
	using withCatalog = createCommandClient<typeof api, true>(catalogStub)
	void withCatalog.catalog.manifest()

	// @ts-expect-error Unknown canonical command path.
	rpc.invoke('admin.docs.reports.missing', { id: 'weekly' })
	// @ts-expect-error The command input requires id.
	rpc.invoke('admin.docs.reports.read', { project: 'weekly' })
	// @ts-expect-error An optional label must be a string when supplied.
	rpc.invoke('admin.docs.reports.read', { id: 'weekly', label: 123 })
}
void probe
