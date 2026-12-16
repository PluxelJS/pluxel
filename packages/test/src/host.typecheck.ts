import {
	defineCommandSpec,
	definePluginCommands,
	type CommandFailure,
	type CommandNotFoundError,
	type CommandPublication,
	type PublicationGoneError,
	type StaticCommandPublication,
} from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'
import { createPermContext, permContext } from '@pluxel/services/permissions'
import {
	definePluginRef,
	type BasePlugin,
	type CallContextEntry,
	type PluginNodeAddress,
} from '@pluxel/core'
import { TaggedError, type AnyTaggedError, type Result } from '@pluxel/core/better-result'
import type { TestHost } from './index'
import { createTestHost } from './index'

type Equal<Left, Right> =
	(<T>() => T extends Left ? 1 : 2) extends <T>() => T extends Right ? 1 : 2 ? true : false
type Assert<Value extends true> = Value

declare class FirstPlugin extends BasePlugin {
	readonly first: true
}
declare class SecondPlugin extends BasePlugin {
	readonly second: true
}
declare const host: TestHost
const fork = FirstPlugin.nodeAddress('east')

const single = host.start(FirstPlugin.nodeAddress())
type Single = Assert<Equal<Awaited<typeof single>, FirstPlugin>>

const batch = host.start([FirstPlugin.nodeAddress(), fork, SecondPlugin.nodeAddress()] as const)
type Batch = Assert<Equal<Awaited<typeof batch>, readonly [FirstPlugin, FirstPlugin, SecondPlugin]>>

const choice = Math.random() > 0.5 ? FirstPlugin.nodeAddress() : SecondPlugin.nodeAddress()
const chosen = host.start(choice)
type Chosen = Assert<Equal<Awaited<typeof chosen>, FirstPlugin | SecondPlugin>>
// @ts-expect-error Node selection has one address form; constructors belong to catalog assembly.
host.start(FirstPlugin)
declare const plain: PluginNodeAddress
// @ts-expect-error Portable addresses do not identify a source implementation to install.
host.start(plain)
// @ts-expect-error A raw branch cannot supply source implementation evidence.
host.start(Math.random() > 0.5 ? plain : fork)
host.commit((change) => {
	// @ts-expect-error Fork policy requires a fork address, not a default node.
	change.forks.ensure(FirstPlugin.nodeAddress())
})

// @ts-expect-error Batch config is heterogeneous and must use callback-scoped config.seed().
host.start([FirstPlugin.nodeAddress(), SecondPlugin.nodeAddress()] as const, { initialConfig: {} })

host.commit((change) => change.start(FirstPlugin.nodeAddress()))
host.commit((change) => {
	change.catalog.add([FirstPlugin, SecondPlugin])
})
// @ts-expect-error Public hosts require a synchronous callback-scoped draft.
host.commit()
// @ts-expect-error Commit callbacks are synchronous.
host.commit(async (change) => change.start(FirstPlugin.nodeAddress()))
// @ts-expect-error Commit callbacks must not return a value.
host.commit((_change) => FirstPlugin)
host.commit((change) => {
	// @ts-expect-error A fork cannot be a Host-wide provider default.
	change.dependencies.setDefault({ requirement: FirstPlugin, provider: fork })
})

const { fetch } = host.http
const { execute, capture } = host.commands
const { patch } = host.config
void fetch(new URL('/probe', host.http.origin))
const target = { definition: FirstPlugin.address(), name: 'probe' }
const dynamicExecute = execute(target, {})
type DynamicExecute = Assert<Equal<Awaited<typeof dynamicExecute>, Result<unknown, AnyTaggedError>>>
void execute(target, {}, { context: [permContext.of(createPermContext('user:reader'))] })
const dynamicCapture = capture(target)
type DynamicCapture = Assert<
	Equal<typeof dynamicCapture, Result<CommandPublication, CommandNotFoundError>>
>
if (dynamicCapture.isOk()) {
	const dynamicCapturedExecute = dynamicCapture.value.execute({})
	type DynamicCapturedExecute = Assert<
		Equal<Awaited<typeof dynamicCapturedExecute>, Result<unknown, AnyTaggedError>>
	>
	void (null as unknown as DynamicCapturedExecute)
}

class ProbeMissing extends TaggedError('probe_missing')<{
	readonly message: string
	readonly project: string
}> {
	override readonly name = 'ProbeMissing'
	readonly code = 'probe_missing'
}
const firstRef = definePluginRef<FirstPlugin>()
const probeInput = Type.Object({ project: Type.String() })
const probeOutput = Type.Object({ text: Type.String() })
const probeCommands = definePluginCommands(firstRef, {
	read: defineCommandSpec({
		description: 'Read a probe report.',
		input: probeInput,
		output: probeOutput,
		context: { caller: permContext },
		errors: [ProbeMissing],
	}),
	ping: defineCommandSpec({
		description: 'Ping without required context.',
		input: Type.Object({}),
		output: Type.Number(),
	}),
})
const callerContext = [permContext.of(createPermContext('user:reader'))] as const
const staticExecute = execute(probeCommands.read, { project: 'alpha' }, { context: callerContext })
type StaticExecute = Assert<
	Equal<
		Awaited<typeof staticExecute>,
		Result<{ readonly text: string }, CommandFailure | ProbeMissing>
	>
>
const pingExecute = execute(probeCommands.ping, {})
type PingExecute = Assert<Equal<Awaited<typeof pingExecute>, Result<number, CommandFailure>>>
// @ts-expect-error Static CommandDef enforces wire input type.
void execute(probeCommands.read, { project: 123 }, { context: callerContext })
// @ts-expect-error Static CommandDef requires context options when context keys are declared.
void execute(probeCommands.read, { project: 'alpha' })
// @ts-expect-error Static CommandDef requires a tuple supplying all declared context keys.
void execute(probeCommands.read, { project: 'alpha' }, { context: [] })
declare const wideContext: readonly CallContextEntry[]
// @ts-expect-error A non-tuple CallContextEntry[] does not prove required contexts.
void execute(probeCommands.read, { project: 'alpha' }, { context: wideContext })

const staticCapture = capture(probeCommands.read)
type StaticCapture = Assert<
	Equal<
		typeof staticCapture,
		Result<
			StaticCommandPublication<
				typeof probeInput,
				typeof probeOutput,
				{ readonly caller: typeof permContext },
				ProbeMissing
			>,
			CommandNotFoundError | PublicationGoneError
		>
	>
>
if (staticCapture.isOk()) {
	const staticCapturedExecute = staticCapture.value.execute(
		{ project: 'alpha' },
		{ context: callerContext },
	)
	type StaticCapturedExecute = Assert<
		Equal<
			Awaited<typeof staticCapturedExecute>,
			Result<{ readonly text: string }, CommandFailure | ProbeMissing>
		>
	>
	void (null as unknown as StaticCapturedExecute)
	// @ts-expect-error Captured static publication enforces wire input type.
	void staticCapture.value.execute({ project: 123 }, { context: callerContext })
	// @ts-expect-error Captured static publication requires context options when context keys are declared.
	void staticCapture.value.execute({ project: 'alpha' })
	// @ts-expect-error Captured static publication requires a tuple supplying all declared context keys.
	void staticCapture.value.execute({ project: 'alpha' }, { context: [] })
}
const pingCapture = capture(probeCommands.ping)
if (pingCapture.isOk()) {
	const pingCapturedExecute = pingCapture.value.execute({})
	type PingCapturedExecute = Assert<
		Equal<Awaited<typeof pingCapturedExecute>, Result<number, CommandFailure>>
	>
	void (null as unknown as PingCapturedExecute)
}

void patch(FirstPlugin.nodeAddress(), {})

// @ts-expect-error Public author hosts never expose the Host root Context.
host.ctx
// @ts-expect-error Internal services remain behind the framework-only harness.
host.coordinator
// @ts-expect-error Raw staged config access belongs to the internal framework harness.
host.cfg()
// @ts-expect-error Forks are immutable values, not mutable host state.
host.fork()
// @ts-expect-error In-process HTTP is deliberately namespaced under host.http.
host.fetch(new URL('/probe', host.http.origin))
// @ts-expect-error Publication belongs to running Plugins, not a test-host driver.
host.commands.register({})
// @ts-expect-error Workbench is absent unless explicitly enabled.
host.workbench
// @ts-expect-error Vault is built in; its backend configuration belongs under coreConfig.vault.
await createTestHost({ vault: {} })

void (null as unknown as Single)
void (null as unknown as Batch)
void (null as unknown as Chosen)
void (null as unknown as DynamicExecute)
void (null as unknown as DynamicCapture)
void (null as unknown as StaticExecute)
void (null as unknown as PingExecute)
void (null as unknown as StaticCapture)

const withWorkbench = await createTestHost({ workbench: true })
withWorkbench.workbench.open
const withoutWorkbench = await createTestHost()
// @ts-expect-error No Workbench driver on a bare host.
withoutWorkbench.workbench.open
declare const enabled: boolean
const maybeWorkbench = await createTestHost({ workbench: enabled })
maybeWorkbench.workbench?.open
