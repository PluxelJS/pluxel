import type { RpcStub } from 'capnweb'
import { BasePlugin } from '@pluxel/core'
import type { CapnwebCommandApi, CapnwebCommandErrors } from '@pluxel/commands/capnweb'
import { Type } from '@pluxel/commands/typebox'
import { defineCommandApi, defineCommandSpec, definePluginCommands } from '@pluxel/commands/pluxel'
import { expectTypeOf } from 'vitest'

declare class Reports extends BasePlugin {}
const commands = definePluginCommands(Reports, {
	read: defineCommandSpec({
		description: 'Read a report.',
		input: Type.Object({ id: Type.String(), label: Type.Optional(Type.String()) }),
		output: Type.Object({ text: Type.String() }),
	}),
})
const api = defineCommandApi({
	admin: { docs: { reports: commands } },
	read: commands.read,
})

declare const rpc: RpcStub<CapnwebCommandApi<typeof api>>
using report = rpc.admin.docs.reports.read({ id: 'weekly' })
expectTypeOf(await report.text).toEqualTypeOf<string>()
expectTypeOf<
	CapnwebCommandErrors<typeof api>['admin']['docs']['reports']['read']
>().toEqualTypeOf<never>()
using reports = rpc.admin.docs.reports.dup()
await reports.read({ id: 'weekly' })
await rpc.read({ id: 'weekly' })
// @ts-expect-error The command input requires id.
rpc.admin.docs.reports.read({ project: 'weekly' })
// @ts-expect-error An optional label must be a string when supplied.
rpc.admin.docs.reports.read({ id: 'weekly', label: 123 })
