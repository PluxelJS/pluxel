import { newHttpBatchRpcSession, type RpcStub, type RpcTarget } from 'capnweb'
import { BasePlugin, definePluginRef } from '@pluxel/core'
import {
	createCommandClient,
	readCommandFailure,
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
		annotations: { effect: 'read' },
	}),
}
const commands = definePluginCommands(reportsRef, {
	reports: reportSpecs,
	ping: defineCommandSpec({
		description: 'Check report service availability.',
		input: Type.Object({ id: Type.String() }),
		output: Type.Object({ ok: Type.Boolean() }),
		annotations: { effect: 'read' },
	}),
})
const api = defineCommandApi({
	admin: { docs: { reports: commands.reports } },
	ping: commands.ping,
})

declare const stub: RpcStub<CommandGatewayRpc>
declare const catalogStub: RpcStub<CommandGatewayCatalogRpc>
declare const unrelated: RpcStub<RpcTarget & { ping(): string }>

async function probe() {
	using rpc = createCommandClient<typeof api>(stub)
	using report = rpc.invoke('admin.docs.reports.read', { id: 'weekly' })
	expectTypeOf(await report.text).toEqualTypeOf<string>()
	expectTypeOf<CommandApiErrors<typeof api>['admin.docs.reports.read']>().toEqualTypeOf<never>()
	const failure = readCommandFailure(new Error())
	if (failure?._tag === 'CommandRejectedError' && failure.path === 'admin.docs.reports.read') {
		// @ts-expect-error The public path does not validate the JSON details.
		void failure.details.project
	}
	// @ts-expect-error A static error union cannot validate an arbitrary RPC rejection.
	readCommandFailure<CommandApiErrors<typeof api>['ping']>(new Error())
	using copy = rpc.dup()
	await copy.invoke('admin.docs.reports.read', { id: 'weekly' })
	await rpc.invoke('ping', { id: 'weekly' })

	// @ts-expect-error An invoke-only stub cannot expose the catalog.
	void rpc.catalog
	using withCatalog = createCommandClient<typeof api>(catalogStub)
	void withCatalog.catalog.manifest()
	using copyWithCatalog = withCatalog.dup()
	void copyWithCatalog.catalog.search({ query: 'report' })
	// @ts-expect-error No invoke method on this RPC endpoint.
	createCommandClient<typeof api>(unrelated)
	using implicit = createCommandClient<typeof api>(
		newHttpBatchRpcSession('https://example.invalid'),
	)
	// @ts-expect-error A transport with no declared catalog can only assume invoke.
	void implicit.catalog

	// @ts-expect-error Unknown canonical command path.
	rpc.invoke('admin.docs.reports.missing', { id: 'weekly' })
	// @ts-expect-error The command input requires id.
	rpc.invoke('admin.docs.reports.read', { project: 'weekly' })
	// @ts-expect-error An optional label must be a string when supplied.
	rpc.invoke('admin.docs.reports.read', { id: 'weekly', label: 123 })
}
void probe
