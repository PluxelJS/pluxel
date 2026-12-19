import {
	defineCommandSpec,
	definePluginCommands,
	type CommandDef,
	type CommandGroup,
	type CommandSpec,
} from '@pluxel/commands/pluxel'
import { Type, type TObject, type TString } from '@pluxel/commands/typebox'
import {
	BasePlugin,
	Plugin,
	PluginPart,
	definePluginRef,
	isForkablePlugin,
	type PluginConstructor,
	type PluginFork,
	type PluginInit,
	type PluginNodeAddress,
	type PluginRef,
} from '@pluxel/core'
import {
	defineHostApplication,
	plugin,
	startHost,
	type HostApplication,
	type HostApplicationFactory,
	type PluginHost,
} from '@pluxel/host'
import {
	defineApplication,
	type PortableApplication,
	type PortableApplicationFactory,
} from '@pluxel/host/application'
import { defineProduct, type ProductDescriptor } from '@pluxel/services/management/product'
import { defineNodeModule, type NodeModuleDeclaration } from '@pluxel/services/node'
import { definePluginPermissions, type Perm } from '@pluxel/services/permissions'
import { defineWorkerTask, type WorkerTaskDeclaration } from '@pluxel/services/workers'
import {
	workbench,
	type WorkbenchAttachment,
	type WorkbenchContent,
	type WorkbenchContentData,
	type WorkbenchContentSchema,
	type WorkbenchContentSlot,
	type WorkbenchContentSlotMap,
	type WorkbenchDefinition,
	type WorkbenchStateView,
	type WorkbenchView,
} from '@pluxel/workbench'
import * as v from 'valibot'

export type IsolatedPartConfigInput = { readonly ttlSeconds?: number | undefined }
export type IsolatedPartConfigOutput = { readonly ttlSeconds?: number | undefined }
export const IsolatedPartConfigSchema: v.GenericSchema<
	IsolatedPartConfigInput,
	IsolatedPartConfigOutput
> = v.object({
	ttlSeconds: v.optional(v.number(), 60),
})

export class IsolatedCachePart extends PluginPart {
	declare static readonly $spec: typeof IsolatedPartConfigSchema
	private readonly config = this.$use.config(IsolatedPartConfigSchema)

	readTtl(): number {
		return this.config.ttlSeconds ?? 60
	}
}

export type IsolatedPluginConfigInput = { readonly region?: string | undefined }
export type IsolatedPluginConfigOutput = { readonly region?: string | undefined }
export const IsolatedPluginConfigSchema: v.GenericSchema<
	IsolatedPluginConfigInput,
	IsolatedPluginConfigOutput
> = v.object({
	region: v.optional(v.string(), 'us-east'),
})

@Plugin({ displayName: 'Isolated Demo' })
export class IsolatedDemoPlugin extends BasePlugin {
	static readonly forkable = true
	declare static readonly $spec: {
		readonly config: typeof IsolatedPluginConfigSchema
		readonly parts: {
			readonly cache: typeof IsolatedCachePart
		}
	}

	private readonly config = this.$use.config(IsolatedPluginConfigSchema)
	private readonly cache = this.$use.part(IsolatedCachePart)

	protected override init(setup: PluginInit): void {
		setup.onConfigUpdate(this.config, ({ desired }) => {
			void desired.region
		})
		void this.config.region
		void this.cache.readTtl()
	}
}

@Plugin({ displayName: 'Isolated Shorthand' })
export class IsolatedShorthandPlugin extends BasePlugin {
	declare static readonly $spec: typeof IsolatedPluginConfigSchema
	private readonly config = this.$use.config(IsolatedPluginConfigSchema)

	protected override init(): void {
		void this.config.region
	}
}

export const isolatedDemoRef: PluginRef<IsolatedDemoPlugin> = definePluginRef<IsolatedDemoPlugin>()
export const isolatedDefaultAddress: PluginNodeAddress = isolatedDemoRef.nodeAddress()
export const isolatedForkAddress: PluginNodeAddress = isolatedDemoRef.nodeAddress('east')
export const isolatedEastFork: PluginFork<typeof IsolatedDemoPlugin> =
	IsolatedDemoPlugin.fork('east')

export function readForkAddress(ctor: PluginConstructor): PluginNodeAddress | undefined {
	if (!isForkablePlugin(ctor)) return undefined
	return ctor.fork('east').nodeAddress()
}

export interface DemoWorkbenchState {
	readonly count: number
}

export const titleSlotSchema: WorkbenchContentSchema = v.string()
export type DemoContentSlots = WorkbenchContentSlotMap & {
	readonly title: WorkbenchContentData<typeof titleSlotSchema>
}
export type DemoSlotAlias = WorkbenchContentSlot

export const demoWorkbench: WorkbenchDefinition<{
	readonly panel: WorkbenchView<never>
	readonly status: WorkbenchStateView<DemoWorkbenchState>
	readonly article: WorkbenchContent<DemoContentSlots>
	readonly badge: WorkbenchAttachment<never>
}> = workbench.define({
	owner: isolatedDemoRef,
	moduleUrl: import.meta.url,
	entries: {
		panel: workbench.view<never>({
			renderer: './ui/panel.tsx',
			placement: { kind: 'tab', label: 'Panel' },
		}),
		status: workbench.stateView<DemoWorkbenchState>({
			renderer: './ui/status.tsx',
			placement: { kind: 'tab', label: 'Status' },
		}),
		article: workbench.content({
			document: './docs/article.md',
			slots: {
				title: workbench.data(titleSlotSchema),
			},
			placement: { kind: 'tab', label: 'Article' },
		}),
		badge: workbench.attachment<never>({
			renderer: './ui/badge.tsx',
		}),
	},
})

export const pingInput: TObject<{ readonly target: TString }> = Type.Object({
	target: Type.String(),
})
export const pingOutput: TObject<{ readonly ok: TString }> = Type.Object({
	ok: Type.String(),
})

export const pingSpec: CommandSpec<typeof pingInput, typeof pingOutput> = defineCommandSpec({
	description: 'Ping target',
	input: pingInput,
	output: pingOutput,
	annotations: { effect: 'read' },
})

export const demoCommands: CommandGroup<{
	readonly ping: CommandDef<typeof pingInput, typeof pingOutput>
}> = definePluginCommands(isolatedDemoRef, {
	ping: pingSpec,
})

export const demoPermissions: Perm.PluginDeclaration<{ readonly room: StringConstructor }, 'send'> =
	definePluginPermissions(isolatedDemoRef, {
		scopes: {
			room: { type: String, label: 'Room' },
		},
		actions: {
			send: {
				description: 'Send a message',
				defaultEffect: 'deny',
				scopes: ['room'],
			},
		},
	})

export const demoNodeModule: NodeModuleDeclaration = defineNodeModule({
	moduleUrl: import.meta.url,
	entry: './node/demo.ts',
})

export const demoWorkerTask: WorkerTaskDeclaration<{ readonly value: number }, number> =
	defineWorkerTask({
		moduleUrl: import.meta.url,
		entry: './workers/demo.ts',
	})

export const demoProduct: ProductDescriptor = defineProduct({
	displayName: 'Isolated Demo Host',
})

export const portableApp: PortableApplicationFactory = defineApplication(
	(): PortableApplication => ({
		name: 'isolated-portable',
		plugins: [
			IsolatedDemoPlugin,
			IsolatedDemoPlugin.fork('east'),
			plugin(IsolatedShorthandPlugin, { config: { region: 'eu-west' } }),
		],
		policy: {
			defaultAutoStart: true,
		},
	}),
)

export function startPortableOnNode(): Promise<PluginHost> {
	return startHost(portableApp)
}

const app: HostApplicationFactory = defineHostApplication((): HostApplication => ({
	name: 'isolated-host',
	plugins: [
		IsolatedDemoPlugin,
		isolatedEastFork,
		plugin(IsolatedShorthandPlugin, { autoStart: false }),
	],
	policy: {
		defaultAutoStart: true,
	},
}))

export default app
