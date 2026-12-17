import { expectTypeOf } from 'vitest'
import * as v from 'valibot'
import {
	BasePlugin,
	PLUXEL_SPEC,
	SERVICE_ACCESS,
	definePluginRef,
	defineServiceRef,
	type Context,
	type Effects,
	type EventsBus,
	type PluginContext,
	type RootContext,
	type ServiceRef,
} from '@pluxel/core'
import {
	installOwnerViewService,
	installRootService,
	installScopeService,
} from '@pluxel/core/internal'
import { enterOwnerInvocation, type OwnerInvocationLease } from '@pluxel/core/invocation'
import {
	inspectVaultRelease,
	sealVault,
	type VaultAdmin,
	type VaultBlobsHandle,
	type VaultErrorCode,
	type VaultKvHandle,
	type VaultKvTransaction,
	type VaultPrefixSubscription,
	type VaultScopeInput,
	type VaultSubscription,
} from '@pluxel/core/vault'

declare module '@pluxel/core' {
	interface Events {
		'typecheck:ping': [count: number]
	}
}

// 1. EventsService dual-track surface (channel / group / bus).
export function eventsSurface(ctx: PluginContext, root: RootContext): void {
	expectTypeOf(ctx.events.bus).toEqualTypeOf<EventsBus>()
	const off = ctx.events.bus.on('typecheck:ping', (count) => {
		expectTypeOf(count).toEqualTypeOf<number>()
	})
	off()
	root.events.bus.emit('typecheck:ping', 1)
	const ch = ctx.events.channel<readonly [string]>()
	ch.emit('ok')
	const grouped = ctx.events.group((channel) => ({
		changed: channel<readonly [number]>(),
	}))
	grouped.changed.emit(1)

	// @ts-expect-error Ambient bus methods moved under ctx.events.bus.
	ctx.events.on('typecheck:ping', () => {})
	// @ts-expect-error Ambient bus methods moved under ctx.events.bus.
	ctx.events.once('typecheck:ping', () => {})
	// @ts-expect-error Ambient bus methods moved under ctx.events.bus.
	ctx.events.emit('typecheck:ping', 1)
	// @ts-expect-error Ambient bus methods moved under ctx.events.bus.
	ctx.events.off('typecheck:ping', () => {})
	// @ts-expect-error Ambient bus methods moved under ctx.events.bus.
	ctx.events.waitFor('typecheck:ping')
}

// 2. ServiceAccess compile-time enforcement on defineServiceRef<T>(), ctx.service(), and installers.
abstract class RootOnlyService {
	static readonly access = 'root' as const
	declare readonly [SERVICE_ACCESS]: 'root'
	abstract manage(): void
}

abstract class OwnerOnlyService {
	static readonly access = 'owner' as const
	declare readonly [SERVICE_ACCESS]: 'owner'
	abstract register(): void
}

abstract class SharedService {
	static readonly access = 'all' as const
	declare readonly [SERVICE_ACCESS]: 'all'
	abstract status(): string
}

declare const rootOnlyRef: ReturnType<typeof defineServiceRef<RootOnlyService>>
declare const ownerOnlyRef: ReturnType<typeof defineServiceRef<OwnerOnlyService>>
declare const sharedRef: ReturnType<typeof defineServiceRef<SharedService>>

expectTypeOf(rootOnlyRef).toEqualTypeOf<ServiceRef<RootOnlyService, 'root'>>()
expectTypeOf(ownerOnlyRef).toEqualTypeOf<ServiceRef<OwnerOnlyService, 'owner'>>()
expectTypeOf(sharedRef).toEqualTypeOf<ServiceRef<SharedService, 'all'>>()

export function serviceAccessSurface(
	root: RootContext,
	plugin: PluginContext,
	genericCtx: Context,
): void {
	expectTypeOf(root.service(RootOnlyService)).toEqualTypeOf<RootOnlyService>()
	expectTypeOf(root.service(rootOnlyRef)).toEqualTypeOf<RootOnlyService | undefined>()
	expectTypeOf(root.service(SharedService)).toEqualTypeOf<SharedService>()
	expectTypeOf(root.service(sharedRef)).toEqualTypeOf<SharedService | undefined>()

	expectTypeOf(plugin.service(OwnerOnlyService)).toEqualTypeOf<OwnerOnlyService>()
	expectTypeOf(plugin.service(ownerOnlyRef)).toEqualTypeOf<OwnerOnlyService | undefined>()
	expectTypeOf(plugin.service(SharedService)).toEqualTypeOf<SharedService>()
	expectTypeOf(plugin.service(sharedRef)).toEqualTypeOf<SharedService | undefined>()

	expectTypeOf(genericCtx.service(OwnerOnlyService)).toEqualTypeOf<OwnerOnlyService>()
	expectTypeOf(genericCtx.service(ownerOnlyRef)).toEqualTypeOf<OwnerOnlyService | undefined>()

	// @ts-expect-error Owner-only service definition is rejected on RootContext.
	root.service(OwnerOnlyService)
	// @ts-expect-error Owner-only ServiceRef is rejected on RootContext.
	root.service(ownerOnlyRef)
	// @ts-expect-error Root-only service definition is rejected on PluginContext.
	plugin.service(RootOnlyService)
	// @ts-expect-error Root-only ServiceRef is rejected on PluginContext.
	plugin.service(rootOnlyRef)
	// @ts-expect-error Root-only ServiceRef is rejected on non-root Context.
	genericCtx.service(rootOnlyRef)

	installRootService(RootOnlyService, { create: () => ({}) as RootOnlyService })
	installRootService(SharedService, { create: () => ({}) as SharedService })
	installScopeService(OwnerOnlyService, { create: () => ({}) as OwnerOnlyService })
	installScopeService(SharedService, { create: () => ({}) as SharedService })
	installOwnerViewService(OwnerOnlyService, {
		createRoot: () => ({}),
		createView: () => ({}) as OwnerOnlyService,
	})
	installOwnerViewService(SharedService, {
		createRoot: () => ({}),
		createView: () => ({}) as SharedService,
	})

	// @ts-expect-error installRootService rejects owner-only definitions.
	installRootService(OwnerOnlyService, { create: () => ({}) as OwnerOnlyService })
	// @ts-expect-error installScopeService rejects root-only definitions.
	installScopeService(RootOnlyService, { create: () => ({}) as RootOnlyService })
	// @ts-expect-error installOwnerViewService rejects root-only definitions.
	installOwnerViewService(RootOnlyService, {
		createRoot: () => ({}),
		createView: () => ({}) as RootOnlyService,
	})
}

// 3. TC39 Disposable / AsyncDisposable on Effects.own() and OwnerInvocationLease.
export function disposalProtocols(effects: Effects, ctx: PluginContext): void {
	const named = { dispose() {} }
	const namedAsync = { async dispose() {} }
	const syncDisp: Disposable = { [Symbol.dispose]() {} }
	const asyncDisp: AsyncDisposable = { async [Symbol.asyncDispose]() {} }
	effects.own(named)
	effects.own(namedAsync)
	effects.own(syncDisp)
	effects.own(asyncDisp)

	// @ts-expect-error Plain objects without dispose or Symbol disposal methods are rejected.
	effects.own({})

	using lease: OwnerInvocationLease = enterOwnerInvocation(ctx)
	expectTypeOf(lease).toExtend<Disposable>()
	expectTypeOf(lease.signal).toEqualTypeOf<AbortSignal>()
}

// 4. Vault refinements: Disposable subscriptions, readonly blobs.list, generateDeployKey, tx.read, PluginNodeTarget, VaultErrorCode.
abstract class VaultToken extends BasePlugin {}
class VaultForkablePlugin extends VaultToken {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
}
declare const vaultRef: ReturnType<typeof definePluginRef<VaultForkablePlugin>>

export async function vaultSurface(
	kv: VaultKvHandle,
	blobs: VaultBlobsHandle,
	admin: VaultAdmin,
	signal: AbortSignal,
): Promise<void> {
	using sub: VaultSubscription<string> = await kv.watch<string>('key', () => {})
	using prefixSub: VaultPrefixSubscription<string> = await kv.watchPrefix<string>('k:', () => {})
	expectTypeOf(sub).toExtend<Disposable>()
	expectTypeOf(prefixSub).toExtend<Disposable>()

	const names = await blobs.list()
	expectTypeOf(names).toEqualTypeOf<readonly string[]>()

	const keyPair = await admin.generateDeployKey({ signal })
	expectTypeOf(keyPair.publicKey).toEqualTypeOf<string>()
	// @ts-expect-error VaultAdmin.generateVaultDeployKey was renamed to generateDeployKey.
	await admin.generateVaultDeployKey()

	const TokenSchema = v.object({ token: v.string() })
	await kv.batch(async (tx: VaultKvTransaction) => {
		const validated = await tx.read('auth', TokenSchema)
		if (validated.exists) {
			expectTypeOf(validated.value).toEqualTypeOf<{ token: string }>()
		}
	})

	const fork = VaultForkablePlugin.fork('eu')
	const scopes: readonly VaultScopeInput[] = [
		{ owner: VaultForkablePlugin },
		{ owner: fork },
		{ owner: fork.nodeAddress() },
		{ owner: vaultRef.nodeAddress() },
	]
	void scopes

	// @ts-expect-error Abstract token cannot be used as VaultScopeInput.owner.
	const badScope1: VaultScopeInput = { owner: VaultToken }
	// @ts-expect-error PluginRef cannot be passed directly as VaultScopeInput.owner.
	const badScope2: VaultScopeInput = { owner: vaultRef }
	void [badScope1, badScope2]

	const sealed = await sealVault(
		[{ owner: VaultForkablePlugin, kind: 'kv', key: 'k', revision: 1, value: 'v' }],
		[keyPair.publicKey],
		{ signal },
	)
	await inspectVaultRelease(sealed, keyPair.privateKey, { signal })

	const errCode: VaultErrorCode = 'invalid_format'
	void errCode
}
