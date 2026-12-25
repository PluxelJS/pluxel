import {
	BasePlugin,
	Plugin,
	type PluginDefaultNodeAddress,
	type PluginDefinitionAddress,
	type PluginForkNodeAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import * as v from 'valibot'
import {
	createHost,
	defineHostApplication,
	defineHostService,
	fromEnv,
	fromFile,
	inlineSecret,
	plugin,
	runHostApplication,
	startHost,
	ConfigMutationRejectedError,
	DeploymentDocumentError,
	DeploymentRevisionConflict,
	HostApplicationStartupError,
	HostPolicyMutationRejectedError,
	HostPolicyPersistenceError,
	HostServicePlanError,
	InputBindingError,
	PluginCatalogError,
	PluginGraphRejectedError,
	PluginRestartUnavailableError,
	PluginStartUnavailableError,
	type EnvInputFormat,
	type EnvOptions,
	type FileInputFormat,
	type FileOptions,
	type HostApplication,
	type HostApplicationFactory,
	type HostConfigSecret,
	type HostDeployment,
	type HostDeploymentReloadApplication,
	type HostDeploymentReloadOptions,
	type HostDeploymentReloadResult,
	type HostDeploymentState,
	type HostDocumentOptions,
	type HostDocumentProvider,
	type HostDocumentStorage,
	type HostEnvironmentVariables,
	type HostExternalPluginEntry,
	type HostOperationOptions,
	type HostPluginConfig,
	type HostPluginConfigResultOk,
	type HostPluginEntry,
	type HostPluginForkOptions,
	type HostPluginStatusOverview,
	type HostPluginTarget,
	type HostPolicy,
	type HostPolicyResult,
	type HostProviderDefault,
	type HostStartupContext,
	type HostStartupInput,
	type PluginHost,
	type RunHostApplicationOptions,
	type StartHostOptions,
} from '@pluxel/host'
import {
	defineApplication as definePortableApplication,
	plugin as portablePlugin,
	installOwnerViewService,
	installRootService,
	installScopeService,
	type ApplicationEnvironment,
	type PortableApplication,
	type PortableApplicationFactory,
} from '@pluxel/host/application'
import {
	createEmbeddedHost,
	defineApplication as defineEmbeddedApplication,
	plugin as embeddedPlugin,
	startEmbeddedHost,
	type EmbeddedHostOptions,
} from '@pluxel/host/embedded'
import {
	createWorkerHost,
	defineApplication as defineWorkerApplication,
	plugin as workerPlugin,
	startWorkerHost,
	ScriptError,
	type ScriptSdk,
	type WorkerHost,
	type WorkerHostOptions,
} from '@pluxel/host/cloudflare'
import {
	fromEnv as bindingFromEnv,
	fromFile as bindingFromFile,
	inlineSecret as bindingInlineSecret,
	type EnvOptions as BindingEnvOptions,
	type FileOptions as BindingFileOptions,
} from '@pluxel/host/bindings'
import {
	PluginSourceBusyError,
	PluginSourceRequiredError,
	readPluginSourceImpact,
	requirePluginSource,
	type PluginSourceImpact,
	type PluginSourcePackageInput,
} from '@pluxel/host/sources'
import type {
	ScriptControlCallOptions,
	ScriptControlClient,
	ScriptControlResultOptions,
	ScriptTargetDescription,
} from '@pluxel/host/script-control'
import type { HostEnvironmentVariables as EnvEntryType } from '@pluxel/host/environment'

const ConfigSchema = v.object({ count: v.optional(v.number(), 1), tag: v.optional(v.string()) })

@Plugin()
class ForkableConfigured extends BasePlugin {
	static readonly forkable = true
	declare static readonly $spec: typeof ConfigSchema
	readonly config = this.$use.config(ConfigSchema)
}

@Plugin()
class NonForkableUnconfigured extends BasePlugin {}

abstract class ExampleToken extends BasePlugin {
	abstract ok(): boolean
}

@Plugin({ provides: ExampleToken })
class ExampleProvider extends ExampleToken {
	ok() {
		return true
	}
}

// 1. plugin() compile-time guards on $spec / forkable
plugin(ForkableConfigured, { config: { count: 2 } })
plugin(ForkableConfigured.fork('east'), { config: { tag: 'east' } })
plugin(ForkableConfigured.fork('staged'), { deploy: false, config: { tag: 'staged' } })
plugin(NonForkableUnconfigured, { autoStart: true })

// @ts-expect-error non-forkable plugin cannot fork
NonForkableUnconfigured.fork('east')
// @ts-expect-error nested forks option was removed
plugin(ForkableConfigured, { forks: { east: {} } })
// @ts-expect-error unconfigured plugin cannot declare config
plugin(NonForkableUnconfigured, { config: { any: 1 } })
// @ts-expect-error configured plugin checks config field types
plugin(ForkableConfigured, { config: { count: 'not-a-number' } })
// @ts-expect-error trimTrailingNewline file cannot be used as JSON layer
plugin(ForkableConfigured, { config: fromFile('a.json', { trimTrailingNewline: true }) })

// 2. Sources & bindings format guards
fromEnv('KEY', { format: 'text' })
fromEnv('KEY', { format: 'json' })
// @ts-expect-error auto format was removed
fromEnv('KEY', { format: 'auto' })
// @ts-expect-error auto format was removed
fromFile('a.txt', { format: 'auto' })
// @ts-expect-error trimTrailingNewline is forbidden for JSON format
fromFile('a.json', { format: 'json', trimTrailingNewline: true })
// @ts-expect-error trimTrailingNewline is forbidden for binary format
fromFile('a.bin', { format: 'binary', trimTrailingNewline: false })

// 3. defineHostApplication<TBindings> & startHost bindings requirement
const appWithBindings = defineHostApplication<{ port: number }>((startup) => {
	const _port: number = startup.bindings.port
	const _env: HostEnvironmentVariables = startup.env
	void _port
	void _env
	return { document: 'session', plugins: [ForkableConfigured, ForkableConfigured.fork('east')] }
})
void (() => startHost(appWithBindings, { bindings: { port: 3000 } }))
// @ts-expect-error bindings is required when TBindings has required keys
void (() => startHost(appWithBindings))

const appDefault = defineHostApplication(() => ({
	policy: { defaultAutoStart: true },
	plugins: [NonForkableUnconfigured],
}))
void (() => startHost(appDefault))
void (() => startHost(appDefault, { env: { A: '1' }, root: '/tmp', mode: 'test' }))
const portableApp = definePortableApplication(() => ({
	plugins: [NonForkableUnconfigured],
}))
void (() => startHost(portableApp))

// 4. PluginHost target narrowings
declare const host: PluginHost
void (() => host.policy.setProviderDefault({ token: ExampleToken, provider: ExampleProvider }))
void (() =>
	host.policy.setProviderDefault({
		token: ExampleToken,
		// @ts-expect-error forks cannot be global provider defaults
		provider: ForkableConfigured.fork('east'),
	}))
void (() => host.forks.ensure(ForkableConfigured.fork('east'), { config: { tag: 'east' } }))
// @ts-expect-error default node cannot be passed to forks.ensure
void (() => host.forks.ensure(ForkableConfigured))
void (() => host.config.patch(ForkableConfigured, { set: { count: 2 } }))
void (() => host.deployment.previewPending())

// 5. ScriptSdk.plugin() target branches
declare const sdk: ScriptSdk
const configuredRef = sdk.plugin(ForkableConfigured)
void (() => configuredRef.config.patch({ set: { count: 3 } }))
void (() => configuredRef.instance())
const unconfiguredRef = sdk.plugin(NonForkableUnconfigured)
void (() => unconfiguredRef.instance())
// @ts-expect-error unconfigured concrete plugin omits .config
void unconfiguredRef.config
declare const plainAddr: PluginNodeAddress
const plainRef = sdk.plugin(plainAddr)
void (() => plainRef.config.get())
// @ts-expect-error plain address omits .instance
void plainRef.instance

// 6. ScriptTargetDescription is closed (no open index signature)
const _validDesc: ScriptTargetDescription = {
	protocol: 4,
	instanceId: 'dev',
	codeKinds: ['artifact'],
}
const _invalidDesc: ScriptTargetDescription = {
	protocol: 4,
	instanceId: 'dev',
	codeKinds: ['artifact'],
	// @ts-expect-error unknown properties rejected on ScriptTargetDescription
	extraField: true,
}

// Keep all imported public types & values live so tsc validates every re-export
export type PublicExportsCheck = [
	PluginDefaultNodeAddress,
	PluginDefinitionAddress,
	PluginForkNodeAddress,
	PluginNodeAddress,
	EnvInputFormat,
	EnvOptions,
	FileInputFormat,
	FileOptions,
	HostApplication,
	HostApplicationFactory,
	HostConfigSecret,
	HostDeployment,
	HostDeploymentReloadApplication,
	HostDeploymentReloadOptions,
	HostDeploymentReloadResult,
	HostDeploymentState,
	HostDocumentOptions,
	HostDocumentProvider,
	HostDocumentStorage,
	HostEnvironmentVariables,
	HostExternalPluginEntry,
	HostOperationOptions,
	HostPluginConfig,
	HostPluginConfigResultOk,
	HostPluginEntry,
	HostPluginForkOptions,
	HostPluginStatusOverview,
	HostPluginTarget,
	HostPolicy,
	HostPolicyResult,
	HostProviderDefault,
	HostStartupContext,
	HostStartupInput,
	PluginHost,
	RunHostApplicationOptions,
	StartHostOptions,
	ApplicationEnvironment,
	PortableApplication,
	PortableApplicationFactory,
	EmbeddedHostOptions,
	WorkerHost,
	WorkerHostOptions,
	BindingEnvOptions,
	BindingFileOptions,
	PluginSourceImpact,
	PluginSourcePackageInput,
	ScriptControlCallOptions,
	ScriptControlClient,
	ScriptControlResultOptions,
	EnvEntryType,
]

void [
	createHost,
	defineHostService,
	inlineSecret,
	runHostApplication,
	ConfigMutationRejectedError,
	DeploymentDocumentError,
	DeploymentRevisionConflict,
	HostApplicationStartupError,
	HostPolicyMutationRejectedError,
	HostPolicyPersistenceError,
	HostServicePlanError,
	InputBindingError,
	PluginCatalogError,
	PluginGraphRejectedError,
	PluginRestartUnavailableError,
	PluginStartUnavailableError,
	definePortableApplication,
	portablePlugin,
	installOwnerViewService,
	installRootService,
	installScopeService,
	createEmbeddedHost,
	defineEmbeddedApplication,
	embeddedPlugin,
	startEmbeddedHost,
	createWorkerHost,
	defineWorkerApplication,
	workerPlugin,
	startWorkerHost,
	ScriptError,
	bindingFromEnv,
	bindingFromFile,
	bindingInlineSecret,
	PluginSourceBusyError,
	PluginSourceRequiredError,
	readPluginSourceImpact,
	requirePluginSource,
	_validDesc,
	_invalidDesc,
]
