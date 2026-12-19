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
	type PluginConstructor,
	type PluginNodeAddress,
} from '@pluxel/core'
import { TaggedError, type AnyTaggedError, type Result } from '@pluxel/core/better-result'
import {
	assertContractExports,
	createTestHost,
	PluginLifecycleAssertionError,
	type CommandsTestDriver,
	type ConfigTestDriver,
	type ContractExportsOptions,
	type ContractExportsReport,
	type HttpTestDriver,
	type PluginBatchStartOptions,
	type PluginConstructorOf,
	type PluginInitialConfigOptions,
	type PluginInstanceFor,
	type PluginInstances,
	type PluginStartOptions,
	type PluginTestChange,
	type PluginTestConfigInput,
	type PluginTestDependencyOverride,
	type PluginTestDependencyOverrideTarget,
	type PluginTestProviderDefault,
	type PluginTestRawConfig,
	type PluginTestTarget,
	type TestHost,
	type TestHostOptions,
	type WorkbenchOpenableEntry,
	type WorkbenchOpenedLocalEntry,
	type WorkbenchTestDriver,
	type WorkbenchTestOpenOptions,
} from './index'

type Equal<Left, Right> =
	(<T>() => T extends Left ? 1 : 2) extends <T>() => T extends Right ? 1 : 2 ? true : false
type Assert<Value extends true> = Value

type FirstConfigSchema = {
	readonly '~standard': {
		readonly version: 1
		readonly vendor: 'test'
		readonly validate: (value: unknown) => { readonly value: { readonly retries: number } }
		readonly types?: {
			readonly input: { readonly retries?: number }
			readonly output: { readonly retries: number }
		}
	}
}
declare const FirstConfig: FirstConfigSchema

declare abstract class AbstractCapability extends BasePlugin {
	abstract read(): string
}
declare class FirstPlugin extends AbstractCapability {
	static readonly forkable: true
	static readonly $spec: typeof FirstConfig
	readonly first: true
	read(): string
}
declare class SecondPlugin extends BasePlugin {
	readonly second: true
}
declare const host: TestHost
const fork = FirstPlugin.fork('east')

// @ts-expect-error Non-forkable Plugins cannot produce a fork target.
SecondPlugin.fork('east')
// @ts-expect-error Abstract capability tokens do not have default node addresses.
AbstractCapability.nodeAddress()
// @ts-expect-error Abstract capability tokens cannot fork.
AbstractCapability.fork('east')

const validFirstConfig: PluginTestConfigInput<typeof FirstPlugin> = { retries: 2 }
const validForkConfig: PluginTestConfigInput<typeof fork> = { retries: 3 }
// @ts-expect-error PluginTestConfigInput enforces $spec config field types.
const invalidFirstConfig: PluginTestConfigInput<typeof FirstPlugin> = { retries: 'bad' }
// @ts-expect-error PluginTestConfigInput enforces $spec config field types on forks.
const invalidForkConfig: PluginTestConfigInput<typeof fork> = { retries: 'bad' }
type SecondConfigInput = Assert<Equal<PluginTestConfigInput<typeof SecondPlugin>, never>>
type FirstCtor = Assert<Equal<PluginConstructorOf<typeof fork>, typeof FirstPlugin>>
void [validFirstConfig, validForkConfig, invalidFirstConfig, invalidForkConfig]

const single = host.start(FirstPlugin)
type Single = Assert<Equal<Awaited<typeof single>, FirstPlugin>>

const forked = host.start(fork, { initialConfig: { retries: 2 } })
type Forked = Assert<Equal<Awaited<typeof forked>, FirstPlugin>>

const batch = host.start([FirstPlugin, fork, SecondPlugin] as const)
type Batch = Assert<Equal<Awaited<typeof batch>, readonly [FirstPlugin, FirstPlugin, SecondPlugin]>>

const choice = Math.random() > 0.5 ? FirstPlugin : SecondPlugin
const chosen = host.start(choice)
type Chosen = Assert<Equal<Awaited<typeof chosen>, FirstPlugin | SecondPlugin>>

// @ts-expect-error Pure default node addresses do not carry source implementation evidence.
host.start(FirstPlugin.nodeAddress())
// @ts-expect-error Pure fork node addresses do not carry source implementation evidence.
host.start(fork.nodeAddress())
// @ts-expect-error Abstract tokens are not concrete Plugin targets.
host.start(AbstractCapability)
declare const plain: PluginNodeAddress
// @ts-expect-error Portable addresses do not identify a source implementation to install.
host.start(plain)
// @ts-expect-error A raw branch cannot supply source implementation evidence.
host.start(Math.random() > 0.5 ? plain : fork)
host.commit((change) => {
	// @ts-expect-error Fork policy requires a fork target, not a default Plugin constructor.
	change.forks.ensure(FirstPlugin)
})

// @ts-expect-error Batch config is heterogeneous and must use callback-scoped config.seed().
host.start([FirstPlugin, SecondPlugin] as const, { initialConfig: {} })

host.commit((change) => change.start(FirstPlugin))
host.commit((change) => {
	change.catalog.add([FirstPlugin, SecondPlugin])
})
// @ts-expect-error Public hosts require a synchronous callback-scoped draft.
host.commit()
// @ts-expect-error Commit callbacks are synchronous.
host.commit(async (change) => change.start(FirstPlugin))
// @ts-expect-error Commit callbacks must not return a value.
host.commit((_change) => FirstPlugin)
host.commit((change) => {
	// @ts-expect-error A fork cannot be a Host-wide provider default.
	change.dependencies.setDefault({ token: AbstractCapability, provider: fork })
})
host.commit((change) => {
	change.dependencies.setDefault({ token: AbstractCapability, provider: FirstPlugin })
	change.dependencies.setOverride({
		consumer: SecondPlugin,
		token: AbstractCapability,
		provider: fork,
	})
})

const { fetch } = host.http
const { execute, capture } = host.commands
const { patch } = host.config
void fetch(new URL('/probe', host.http.origin))
const target = { definition: FirstPlugin.definitionAddress(), name: 'probe' }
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
		annotations: { effect: 'read' },
		context: { caller: permContext },
		errors: [ProbeMissing],
	}),
	ping: defineCommandSpec({
		description: 'Ping without required context.',
		input: Type.Object({}),
		output: Type.Number(),
		annotations: { effect: 'read' },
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

void patch(FirstPlugin, { set: { retries: 1 } })
void patch(fork, { set: { retries: 2 } })
declare const erased: PluginConstructor
void host.start(erased, { initialConfig: { dynamic: true } })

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

const contractCheck: Promise<ContractExportsReport> = assertContractExports({
	root: '/tmp/pkg',
	subpath: './contracts',
} satisfies ContractExportsOptions)
void contractCheck

void (null as unknown as SecondConfigInput)
void (null as unknown as FirstCtor)
void (null as unknown as Single)
void (null as unknown as Forked)
void (null as unknown as Batch)
void (null as unknown as Chosen)
void (null as unknown as DynamicExecute)
void (null as unknown as DynamicCapture)
void (null as unknown as StaticExecute)
void (null as unknown as PingExecute)
void (null as unknown as StaticCapture)

type ExportSurfaceCheck = [
	CommandsTestDriver,
	ConfigTestDriver,
	ContractExportsOptions,
	ContractExportsReport,
	HttpTestDriver,
	PluginBatchStartOptions,
	PluginConstructorOf<typeof FirstPlugin>,
	PluginInitialConfigOptions<typeof FirstPlugin>,
	PluginInstanceFor<typeof FirstPlugin>,
	PluginInstances<readonly [typeof FirstPlugin]>,
	PluginStartOptions,
	PluginTestChange,
	PluginTestConfigInput<typeof FirstPlugin>,
	PluginTestDependencyOverride,
	PluginTestDependencyOverrideTarget,
	PluginTestProviderDefault,
	PluginTestRawConfig,
	PluginTestTarget,
	TestHostOptions,
	WorkbenchOpenableEntry,
	WorkbenchOpenedLocalEntry<WorkbenchOpenableEntry>,
	WorkbenchTestDriver,
	WorkbenchTestOpenOptions<WorkbenchOpenableEntry>,
]
void (null as unknown as ExportSurfaceCheck)
void PluginLifecycleAssertionError

const withBarePlugins = await createTestHost({
	plugins: [FirstPlugin, fork, SecondPlugin],
})
void withBarePlugins
const withWorkbench = await createTestHost({ workbench: true })
withWorkbench.workbench.open
const withoutWorkbench = await createTestHost()
// @ts-expect-error No Workbench driver on a bare host.
withoutWorkbench.workbench.open
declare const enabled: boolean
const maybeWorkbench = await createTestHost({ workbench: enabled })
maybeWorkbench.workbench?.open
