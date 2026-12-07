import { runInNewContext } from 'node:vm'
import {
	BasePlugin,
	comparePluginNodeAddress,
	ContextServiceMissingError,
	definePluginRef,
	defineServiceRef,
	formatPluginDefinitionReference,
	Plugin,
	pluginDefinitionAddressEqual,
	PluginPart,
} from '@pluxel/core'
import { assertPluginLifecycleIssue } from '@pluxel/core/internal/test'
import { defineHostService } from '@pluxel/host'
import { createServiceInternalTestHarness } from '@pluxel/services/internal/test'
import {
	allOf,
	createContext,
	definePerm,
	formatScopeId,
	Perm,
	PermissionEngine,
	permissions,
} from '@pluxel/services/permissions'
import { Result } from '@pluxel/core/better-result'
import { afterEach, expect, it, vi } from 'vitest'

const PermRef = defineServiceRef<Perm>()
const event = createContext('discord:42')

class ReportPart extends PluginPart<ReportFixture> {
	readonly perm = this.ctx.service(Perm)
	readonly handles = this.perm.registerActions(ReportFixture.perms.actions)
}

@Plugin({ forkable: true })
class ReportFixture extends BasePlugin {
	static readonly perms = definePerm.plugin(ReportFixture, {
		scopes: {
			project: { key: 'reports.project', type: String },
		},
		actions: {
			read: {
				action: 'report.read',
				description: 'Read reports',
				defaultEffect: 'allow',
				scopes: ['project'],
			},
			export: {
				action: 'report.export',
				description: 'Export reports',
				defaultEffect: 'deny',
				scopes: ['project'],
			},
		},
	})
	readonly perm = this.ctx.service(Perm)
	readonly registered = this.perm.register(ReportFixture.perms)
	readonly handles = this.registered.actions
	readonly project = this.registered.scopes.project
	readonly part = this.parts.use(ReportPart)

	async invoke(target: Perm.CheckTarget, context: Perm.Context) {
		return {
			caller: this.ctx.caller,
			allowed: await this.ctx.service(Perm).can(target, context),
		}
	}
}

@Plugin()
class ReportsCaller extends BasePlugin {
	constructor(readonly reports: ReportFixture) {
		super()
	}
}

@Plugin()
class AuditFixture extends BasePlugin {
	static readonly channelScope = definePerm.scope(AuditFixture, 'reports.channel', BigInt)
	readonly channel = this.ctx.service(PermRef)?.registerScope(AuditFixture.channelScope)

	channelId(context: Perm.Context) {
		return this.channel && context.get(this.channel)
	}
}

interface EnginePlan {
	readonly allowed: boolean
	readonly cached?: PermissionEngine.Runtime['cached']
	provide?(decisions: PermissionEngine.Decisions): void | Promise<void>
	read?(context: Perm.Context): Promise<boolean>
	view?(): PermissionEngine.View
	viewCan?(action: PermissionEngine.Action): boolean
	stop?(): void
}

const defaultEngine: EnginePlan = { allowed: true }
let enginePlan = defaultEngine

@Plugin()
class EngineFixture extends BasePlugin {
	readonly slot = this.ctx.service(PermissionEngine)
	readonly plan = enginePlan

	protected override async init() {
		const plan = this.plan
		this.ctx.effects.defer(() => plan.stop?.(), { phase: 'shutdown' })
		const decisions = this.slot.provide({
			cached: plan.cached,
			can: async (_action, context) => (plan.read ? plan.read(context) : plan.allowed),
			access: async () =>
				plan.view
					? plan.view()
					: {
							policyRevision: 1,
							expiresAt: null,
							isFresh: true,
							can: plan.viewCan ?? (() => plan.allowed),
						},
		})
		await plan.provide?.(decisions)
	}
}

let duplicateActivated = false
@Plugin()
class DuplicateEngine extends BasePlugin {
	protected override init() {
		this.ctx.service(PermissionEngine).provide({
			can: async () => false,
			access: async () => {
				throw new Error('duplicate engine started')
			},
		})
		duplicateActivated = true
	}
}

afterEach(() => {
	enginePlan = defaultEngine
	duplicateActivated = false
	pendingClaim = undefined
})

it('keeps required lookup strict and an optional audit usable without permissions', async () => {
	await using host = await createServiceInternalTestHarness({ services: [] })
	expect(() => host.ctx.service(Perm)).toThrow(ContextServiceMissingError)
	expect(host.ctx.service(PermRef)).toBeUndefined()
	host.add([AuditFixture, ReportFixture]).start(AuditFixture).start(ReportFixture)
	const failed = await host.commitAllowFail()
	const issue = assertPluginLifecycleIssue(failed, ReportFixture, { kind: 'resolve-failed' })
	expect(issue.error?.name).toBe('ContextServiceMissingError')
	expect(host.require(AuditFixture).channelId(event)).toBeUndefined()
})

it.each([
	[{ mode: 'allow-all' }, true],
	[{ mode: 'default-effect', superSubjects: ['job:administrator'] }, false],
] as const)('evaluates %j with only the root directory installed', async (options, allowed) => {
	await using host = await createServiceInternalTestHarness({ services: [permissions(options)] })
	expect(host.ctx.service(PermRef)).toBe(host.ctx.service(Perm))
	host.add([ReportFixture, AuditFixture]).start(ReportFixture).start(AuditFixture)
	await host.commit()
	const report = host.require(ReportFixture)
	const audit = host.require(AuditFixture)
	expect(() => report.ctx.service(PermissionEngine)).toThrow(ContextServiceMissingError)
	const context = event.with([report.project, 'A'], [audit.channel!, 7n])
	expect(audit.channelId(context)).toBe(7n)
	await expect(report.perm.can(report.handles.export, context)).resolves.toBe(allowed)
	await expect(
		report.perm.can(report.handles.export, createContext('job:administrator')),
	).resolves.toBe(true)
	const view = await report.perm.access(context)
	expect(view.subjectKey).toBe('discord:42')
	expect(view.expiresAt).toBeNull()
	expect(view.checkMany([report.handles.read, report.handles.export])).toEqual([true, allowed])
	expect(view.canAll([report.handles.read, report.handles.export])).toBe(allowed)
	expect(view.canAny([report.handles.read, report.handles.export])).toBe(true)
	expect(
		view.filterAllowed(['read', 'export'] as const, (action) => report.handles[action]),
	).toEqual(allowed ? ['read', 'export'] : ['read'])
})

it('validates every batch handle while short-circuiting policy decisions', async () => {
	const evaluated: string[] = []
	enginePlan = {
		allowed: true,
		viewCan(action) {
			evaluated.push(action.action)
			return action.defaultEffect === 'allow'
		},
	}
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	const east = host.fork(ReportFixture, 'east')
	const west = host.fork(ReportFixture, 'west')
	host.add(EngineFixture).start(EngineFixture).start(east).start(west)
	await host.commit()
	const report = host.require(east)
	const { read, export: exportReport } = report.handles
	const foreign = host.require(west).handles.read
	const view = await report.perm.access(event)

	expect(view.canAll([])).toBe(true)
	expect(view.canAny([])).toBe(false)
	expect(view.canAll([exportReport, read])).toBe(false)
	expect(view.canAny([read, exportReport])).toBe(true)
	expect(evaluated).toEqual([exportReport.action, read.action])

	const forged = { ...read } as Perm.Handle
	expect(() => view.canAll([exportReport, forged])).toThrow(TypeError)
	expect(() => view.canAny([read, forged])).toThrow(TypeError)
	// Foreign handle from another fork resolves via catalog and succeeds on reads.
	expect(view.canAll([read, foreign])).toBe(true)
	expect(view.canAny([exportReport, foreign])).toBe(true)
	const missing = Array<Perm.Handle>(1)
	expect(() => view.canAll(missing)).toThrow(TypeError)
	expect(() => view.canAny(missing)).toThrow(TypeError)
	expect(() => view.checkMany(missing)).toThrow(TypeError)
	const inherited = Array<Perm.Handle>(1)
	Object.setPrototypeOf(inherited, [read])
	expect(() => view.checkMany(inherited)).toThrow('Missing permission action at index 0')
	const own = Array<Perm.Handle>(1)
	Object.defineProperty(own, 0, { value: read, enumerable: false })
	expect(view.checkMany(own)).toEqual([true])
	const changing = [read, exportReport]
	Object.defineProperty(changing, 0, {
		get() {
			changing.pop()
			return read
		},
	})
	expect(() => view.canAny(changing)).toThrow('Missing permission action at index 1')

	const controller = new AbortController()
	const cancellable = await report.perm.access(event.withSignal(controller.signal))
	const reason = new Error('cancelled batch')
	controller.abort(reason)
	expect(() => cancellable.canAll([])).toThrow(reason)
	expect(() => cancellable.canAny([])).toThrow(reason)
})

it('distinguishes denial, invalid decisions and provider errors in single and snapshot checks', async () => {
	let decide = () => false
	enginePlan = {
		get allowed() {
			return decide()
		},
	}
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host.add([EngineFixture, ReportFixture]).start(EngineFixture).start(ReportFixture)
	await host.commit()
	const report = host.require(ReportFixture)
	const handle = report.handles.read
	const view = await report.perm.access(event)
	await expect(report.perm.can(handle, event)).resolves.toBe(false)
	expect(view.can(handle)).toBe(false)

	// @ts-expect-error An engine implemented in JavaScript can return an invalid decision.
	decide = () => 'deny'
	await expect(report.perm.can(handle, event)).rejects.toThrow(TypeError)
	expect(() => view.can(handle)).toThrow(TypeError)

	const failure = new Error('provider failed')
	decide = () => {
		throw failure
	}
	await expect(report.perm.can(handle, event)).rejects.toBe(failure)
	expect(() => view.can(handle)).toThrow(failure)

	// @ts-expect-error JavaScript providers can accidentally implement a synchronous decision as async.
	decide = async () => {
		throw failure
	}
	expect(() => view.can(handle)).toThrow(TypeError)
})

it('rejects malformed provider metadata and enforces the published expiry', async () => {
	const valid: PermissionEngine.View = {
		policyRevision: 1,
		expiresAt: null,
		isFresh: true,
		can: () => true,
	}
	let supplied: unknown = valid
	enginePlan = { allowed: true, view: () => supplied as PermissionEngine.View }
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host.add([EngineFixture, ReportFixture]).start(EngineFixture).start(ReportFixture)
	await host.commit()
	const { perm, handles } = host.require(ReportFixture)
	for (const invalid of [
		{ policyRevision: undefined },
		{ policyRevision: -1 },
		{ expiresAt: Infinity },
		{ expiresAt: undefined },
		{ isFresh: undefined },
		{ isFresh: 'yes' },
	]) {
		supplied = { ...valid, ...invalid }
		await expect(perm.access(event)).rejects.toThrow(TypeError)
	}
	for (const field of ['policyRevision', 'expiresAt', 'isFresh']) {
		supplied = { ...valid, [field]: Promise.reject(new Error(`asynchronous ${field}`)) }
		await expect(perm.access(event)).rejects.toThrow(TypeError)
	}
	let now = Date.now()
	using _clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
	let revision = 0
	let deadline = now
	supplied = {
		...valid,
		get policyRevision() {
			return ++revision
		},
		get expiresAt() {
			return ++deadline
		},
	}
	const view = await perm.access(event)
	expect(view.policyRevision).toBe(1)
	expect(view.expiresAt).toBe(now + 1)
	now++
	expect(view.isFresh).toBe(false)
	expect(() => view.can(handles.read)).toThrow(expect.objectContaining({ code: 'STALE_VIEW' }))
})

it('checks cancellation, freshness, and deadline before invoking the provider view and across user callbacks', async () => {
	let now = 100
	using _clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
	let fresh = true
	const decide = vi.fn(() => true)
	enginePlan = {
		allowed: true,
		view: () => ({
			policyRevision: 1,
			expiresAt: 101,
			get isFresh() {
				return fresh
			},
			can: decide,
		}),
	}
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host.add([EngineFixture, ReportFixture]).start(EngineFixture).start(ReportFixture)
	await host.commit()
	const { perm, handles } = host.require(ReportFixture)
	const root = host.ctx.service(Perm)

	const controller = new AbortController()
	const reason = new Error('cancelled before check')
	const cancelled = await perm.access(event.withSignal(controller.signal))
	expect(cancelled.can(handles.read)).toBe(true)
	controller.abort(reason)
	expect(cancelled.isFresh).toBe(false)
	expect(() => cancelled.can(handles.read)).toThrow(reason)
	expect(decide).toHaveBeenCalledTimes(1)

	const view = await perm.access(event)
	expect(view.can(handles.read)).toBe(true)
	fresh = false
	expect(view.isFresh).toBe(false)
	expect(() => view.can(handles.read)).toThrow(expect.objectContaining({ code: 'STALE_VIEW' }))
	expect(decide).toHaveBeenCalledTimes(2)

	fresh = true
	const timed = await perm.access(event)
	expect(timed.can(handles.read)).toBe(true)
	now = 101
	expect(timed.isFresh).toBe(false)
	expect(() => timed.can(handles.read)).toThrow(expect.objectContaining({ code: 'STALE_VIEW' }))
	expect(decide).toHaveBeenCalledTimes(3)

	now = 100
	const batch = await perm.access(event)
	expect(() =>
		batch.filterAllowed([handles.read], (handle) => {
			root.registerScope(definePerm.rootScope('reports.during-filter', String))
			return handle
		}),
	).toThrow(expect.objectContaining({ code: 'STALE_VIEW' }))

	const getterView = await perm.access(event)
	const getterBatch = [handles.read]
	Object.defineProperty(getterBatch, 0, {
		get() {
			root.registerScope(definePerm.rootScope('reports.during-batch-getter', String))
			return handles.read
		},
	})
	expect(() => getterView.checkMany(getterBatch)).toThrow(
		expect.objectContaining({ code: 'STALE_VIEW' }),
	)
})

it('observes Host changes and NaN cancellation during view binding and freshness reads', async () => {
	let onFresh: (() => void) | undefined
	const read = vi.fn(() => ({
		policyRevision: 1,
		expiresAt: null,
		get isFresh() {
			const callback = onFresh
			onFresh = undefined
			callback?.()
			return true
		},
		can: () => true,
	}))
	enginePlan = { allowed: true, view: read }
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host.add([EngineFixture, ReportFixture]).start(EngineFixture).start(ReportFixture)
	await host.commit()
	const { perm, handles } = host.require(ReportFixture)
	const root = host.ctx.service(Perm)
	onFresh = () => root.registerScope(definePerm.rootScope('reports.at-bind', String))
	const view = await perm.access(event)
	expect(view.isFresh).toBe(true)
	expect(read).toHaveBeenCalledTimes(2)

	const controller = new AbortController()
	const context = event.withSignal(controller.signal)
	const cancellable = await perm.access(context)
	controller.abort(Number.NaN)
	expect(cancellable.isFresh).toBe(false)
	let caught: unknown
	try {
		cancellable.can(handles.read)
	} catch (error) {
		caught = error
	}
	expect(Object.is(caught, Number.NaN)).toBe(true)

	const duringBinding = new AbortController()
	const reason = new Error('cancelled by provider freshness')
	onFresh = () => duringBinding.abort(reason)
	await expect(perm.access(event.withSignal(duringBinding.signal))).rejects.toBe(reason)
})

it('shares a generation view with its Part and in a caller view, while forks retain distinct handles', async () => {
	await using host = await createServiceInternalTestHarness({
		services: [permissions({ mode: 'allow-all' })],
	})
	const east = host.fork(ReportFixture, 'east')
	const west = host.fork(ReportFixture, 'west')
	host.add(ReportsCaller).override(ReportsCaller, ReportFixture, east)
	host.start(east).start(west).start(ReportsCaller)
	await host.commit()
	const eastReport = host.require(east)
	const westReport = host.require(west)
	const caller = host.require(ReportsCaller)
	const handle = eastReport.handles.export
	const context = event.with(eastReport.project, 'A')
	expect(eastReport.part.perm).toBe(eastReport.perm)
	expect(eastReport.part.handles.export).toBe(handle)
	expect(westReport.handles.export).not.toBe(handle)
	expect(westReport.handles.export.definition).toEqual(handle.definition)
	expect(westReport.project).toBe(eastReport.project)
	await expect(eastReport.part.perm.can(handle, context)).resolves.toBe(true)
	await expect(caller.reports.invoke(handle, context)).resolves.toEqual({
		caller: caller.ctx,
		allowed: true,
	})
	await expect(caller.reports.invoke(westReport.handles.export, context)).resolves.toEqual({
		caller: caller.ctx,
		allowed: true,
	})
	await expect(westReport.perm.can({ ...handle } as Perm.Handle, context)).rejects.toThrow(
		TypeError,
	)
	const eastView = await eastReport.perm.access(context)
	const westView = await westReport.perm.access(context)

	host.stop(east)
	await host.commit()
	expect(eastView.isFresh).toBe(false)
	expect(() => eastView.can(handle)).toThrow(expect.objectContaining({ code: 'STALE_VIEW' }))
	expect(westView.isFresh).toBe(true)
	await expect(eastReport.perm.can(handle, context)).resolves.toBe(false)
	// West is still running ReportFixture, so reading ReportFixture's action via handle resolves via catalog.
	await expect(westReport.perm.can(handle, context)).resolves.toBe(true)
	const reason = new Error('cancelled after owner shutdown')
	await expect(
		eastReport.perm.can(handle, context.withSignal(AbortSignal.abort(reason))),
	).rejects.toBe(reason)

	host.start(east)
	await host.commit()
	const restarted = host.require(east)
	expect(restarted.project).toBe(eastReport.project)
	await expect(restarted.perm.can(handle, context)).resolves.toBe(true)
	await expect(restarted.perm.can(restarted.handles.export, context)).resolves.toBe(true)
})

const contestedName = 'permission.fixture.contested'
const rootDuringPreparation = definePerm.rootScope('permission.fixture.during-prepare', String)
let initFailureContext: Perm.Context | undefined
let hookFailureContext: Perm.Context | undefined

@Plugin({ forkable: true })
class ContestedClaim extends BasePlugin {
	static readonly textScope = definePerm.scope(ContestedClaim, contestedName, String)
	static readonly integerScope = definePerm.scope(ContestedClaim, contestedName, Number)
	static readonly labelConflictScope = definePerm.scope(ContestedClaim, contestedName, String, {
		label: 'Different Label',
	})
	static readonly actionsDef = definePerm.actions(ContestedClaim, {
		read: { action: 'report.read', description: 'Read reports', defaultEffect: 'allow' },
		export: { action: 'report.export', description: 'Export reports', defaultEffect: 'deny' },
	})
	readonly perm = this.ctx.service(Perm)
	readonly key =
		this.ctx.pluginInfo.nodeAddress.variant === 'fork' &&
		this.ctx.pluginInfo.nodeAddress.forkId === 'integer'
			? this.perm.registerScope(ContestedClaim.integerScope)
			: this.ctx.pluginInfo.nodeAddress.variant === 'fork' &&
				  this.ctx.pluginInfo.nodeAddress.forkId === 'label'
				? this.perm.registerScope(ContestedClaim.labelConflictScope)
				: this.perm.registerScope(ContestedClaim.textScope)
	readonly actions = this.perm.registerActions(ContestedClaim.actionsDef)
}

@Plugin({ forkable: true })
class ForkPolicy extends BasePlugin {
	protected override init() {
		const node = this.ctx.pluginInfo.nodeAddress
		this.ctx.service(Perm).registerActions(
			definePerm.actions(ForkPolicy, {
				read: {
					action: 'fork.read',
					description: 'Read',
					defaultEffect: node.variant === 'fork' && node.forkId === 'restricted' ? 'deny' : 'allow',
				},
			}),
		)
	}
}

it('rejects competing fork declarations and publishes a replacement without rewriting other definitions', async () => {
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	const primary = host.fork(ForkPolicy, 'primary')
	const restricted = host.fork(ForkPolicy, 'restricted')
	host.add([ReportFixture, EngineFixture]).start(ReportFixture).start(EngineFixture).start(primary)
	await host.commit()
	const { slot } = host.require(EngineFixture)
	const before = slot.catalog
	const key = formatPluginDefinitionReference(ForkPolicy.address())
	const reports = formatPluginDefinitionReference(ReportFixture.address())
	const original = before.action(key, 'fork.read')
	const report = before.action(reports, 'report.read')
	expect(original?.defaultEffect).toBe('allow')
	expect(report).toBeDefined()
	expect('ordinal' in host.require(ReportFixture).handles.read).toBe(false)
	expect(Number.isInteger(original?.ordinal)).toBe(true)
	expect(Number.isInteger(report?.ordinal)).toBe(true)
	expect(original!.ordinal).toBeGreaterThanOrEqual(0)
	expect(report!.ordinal).toBeGreaterThanOrEqual(0)
	expect(original!.ordinal).not.toBe(report!.ordinal)

	host.start(restricted)
	const failed = await host.commitAllowFail()
	assertPluginLifecycleIssue(failed, restricted, {
		kind: 'start-failed',
		message: /conflicting declarations/i,
	})
	expect(slot.catalog).toBe(before)

	host.stop(primary).start(restricted)
	await host.commit()
	const replaced = slot.catalog.action(key, 'fork.read')
	expect(replaced?.defaultEffect).toBe('deny')
	expect(replaced?.ordinal).toBe(original!.ordinal)
	expect(replaced).not.toBe(original)
	expect(slot.catalog.action(reports, 'report.read')).toBe(report)
	expect(before.action(key, 'fork.read')).toBe(original)

	host.stop(restricted)
	await host.commit()
	expect(slot.catalog.action(key, 'fork.read')).toBeUndefined()

	host.start(primary)
	await host.commit()
	expect(slot.catalog.action(key, 'fork.read')?.ordinal).toBe(original!.ordinal)
})

@Plugin()
class InitRejected extends BasePlugin {
	static readonly perms = definePerm.plugin(InitRejected, {
		scopes: { initRejected: { key: 'permission.fixture.init-rejected', type: String } },
		actions: {
			read: { action: 'report.read', description: 'Read reports', defaultEffect: 'allow' },
		},
	})
	protected override init() {
		const perm = this.ctx.service(Perm)
		perm.registerActions(InitRejected.perms.actions)
		initFailureContext = event.with(
			perm.registerScope(InitRejected.perms.scopes.initRejected),
			'rejected',
		)
		throw new Error('fixture init rejected')
	}
}

@Plugin()
class HookRejected extends BasePlugin {
	static readonly perms = definePerm.plugin(HookRejected, {
		scopes: { hookRejected: { key: 'permission.fixture.hook-rejected', type: String } },
		actions: {
			read: { action: 'report.read', description: 'Read reports', defaultEffect: 'allow' },
		},
	})
	protected override init() {
		const perm = this.ctx.service(Perm)
		perm.registerActions(HookRejected.perms.actions)
		hookFailureContext = event.with(
			perm.registerScope(HookRejected.perms.scopes.hookRejected),
			'rejected',
		)
	}
}

const vetoHook = defineHostService({
	name: 'Permission test veto',
	provides: [],
	lifecycle: () => ({
		settleGenerations({ started }) {
			const ctx = started.find(({ pluginInfo }) =>
				pluginDefinitionAddressEqual(pluginInfo.definitionAddress, HookRejected.address()),
			)
			return ctx ? [{ ctx, error: new Error('fixture host hook rejected') }] : undefined
		},
	}),
})

it('commits only surviving actions and scopes and preserves a root registration made after prepare', async () => {
	let rootKey: Perm.ScopeKey<string> | undefined
	let duringPrepare: PermissionEngine.Catalog | undefined
	let engine: EngineFixture | undefined
	const hook = defineHostService({
		name: 'Permission test lifecycle',
		requires: { permissions: Perm },
		provides: [],
		lifecycle: (root) => ({
			prepareCommit({ started }) {
				if (
					!started.some(({ pluginInfo }) =>
						pluginDefinitionAddressEqual(pluginInfo.definitionAddress, ContestedClaim.address()),
					)
				)
					return
				const perm = root.service(Perm)
				rootKey = perm.registerScope(rootDuringPreparation)
				duringPrepare = engine!.slot.catalog
			},
		}),
	})
	await using host = await createServiceInternalTestHarness({
		services: [permissions(), vetoHook, hook],
	})
	host.add(EngineFixture).start(EngineFixture)
	await host.commit()
	engine = host.require(EngineFixture)
	const before = engine.slot.catalog
	const textFork = host.fork(ContestedClaim, 'text')
	const integerFork = host.fork(ContestedClaim, 'integer')
	const labelFork = host.fork(ContestedClaim, 'label')
	const first = comparePluginNodeAddress(textFork, integerFork) < 0 ? textFork : integerFork
	const second = first === textFork ? integerFork : textFork
	host.add([HookRejected, InitRejected])
	for (const candidate of [second, first, labelFork, HookRejected, InitRejected])
		host.start(candidate)
	const summary = await host.commitAllowFail()
	assertPluginLifecycleIssue(summary, second, {
		kind: 'start-failed',
		message: /conflicting types/i,
	})
	assertPluginLifecycleIssue(summary, labelFork, {
		kind: 'start-failed',
		message: /conflicting (?:types|declarations)/i,
	})
	assertPluginLifecycleIssue(summary, HookRejected, {
		kind: 'start-failed',
		message: 'fixture host hook rejected',
	})
	assertPluginLifecycleIssue(summary, InitRejected, {
		kind: 'start-failed',
		message: 'fixture init rejected',
	})
	expect(host.isRunning(first)).toBe(true)
	expect(duringPrepare?.catalogRevision).toBe(before.catalogRevision + 1)
	expect(duringPrepare?.scopes.list().map(({ scopeId }) => scopeId)).toEqual([
		rootDuringPreparation.scopeId,
	])
	const committed = engine.slot.catalog
	expect(committed.catalogRevision).toBe(before.catalogRevision + 2)
	const contestedId = formatScopeId(ContestedClaim.address(), contestedName)
	expect(
		committed.scopes
			.list()
			.map(({ scopeId }) => scopeId)
			.sort(),
	).toEqual([contestedId, rootDuringPreparation.scopeId].sort())
	const committedActions = [...committed.actions()]
	expect(
		committedActions.map(({ definition }) => formatPluginDefinitionReference(definition)),
	).toEqual([
		formatPluginDefinitionReference(ContestedClaim.address()),
		formatPluginDefinitionReference(ContestedClaim.address()),
	])
	expect(committedActions.map(({ ordinal }) => ordinal).sort((a, b) => a - b)).toEqual([0, 1])
	expect(host.ctx.service(Perm).registerScope(rootDuringPreparation)).toBe(rootKey)
	expect(engine.slot.catalog).toBe(committed)
	expect(() => initFailureContext!.toScopes()).toThrow(TypeError)
	expect(() => hookFailureContext!.toScopes()).toThrow(TypeError)
	expect(
		host.ctx
			.service(Perm)
			.registerScope(definePerm.rootScope(HookRejected.perms.scopes.hookRejected.key, Number)).key,
	).toBe(HookRejected.perms.scopes.hookRejected.key)
})

const HookRejectedRef = definePluginRef<HookRejected>()
const observedOptionalProvider: boolean[] = []

@Plugin({ forkable: true })
class OptionalClaim extends BasePlugin {
	static readonly textScope = definePerm.scope(OptionalClaim, contestedName, String)
	static readonly integerScope = definePerm.scope(OptionalClaim, contestedName, Number)
	static readonly actionsDef = definePerm.actions(OptionalClaim, {
		read: { action: 'report.read', description: 'Read reports', defaultEffect: 'allow' },
	})
	protected override init() {
		const node = this.ctx.pluginInfo.nodeAddress
		const perm = this.ctx.service(Perm)
		if (node.variant === 'fork' && node.forkId === 'anchor') {
			perm.registerScope(OptionalClaim.textScope)
			perm.registerActions(OptionalClaim.actionsDef)
			return
		}
		const provider = this.plugins.optional(HookRejectedRef)
		observedOptionalProvider.push(provider !== undefined)
		if (provider) perm.registerScope(OptionalClaim.textScope)
		else perm.registerScope(OptionalClaim.integerScope)
		perm.registerActions(OptionalClaim.actionsDef)
	}
}

it('keeps earlier surviving contributions when an optional consumer returns for a second settlement', async () => {
	observedOptionalProvider.length = 0
	await using host = await createServiceInternalTestHarness({ services: [permissions(), vetoHook] })
	const anchor = host.fork(OptionalClaim, 'anchor')
	const consumer = host.fork(OptionalClaim, 'consumer')
	host.add([EngineFixture, HookRejected])
	for (const plugin of [EngineFixture, HookRejected, anchor, consumer]) host.start(plugin)
	const summary = await host.commitAllowFail()
	expect(observedOptionalProvider).toEqual([true, false])
	assertPluginLifecycleIssue(summary, consumer, {
		kind: 'start-failed',
		message: /conflicting types/i,
	})
	expect(host.isRunning(anchor)).toBe(true)
	const catalog = host.require(EngineFixture).slot.catalog
	expect(catalog.catalogRevision).toBe(1)
	expect(catalog.scopes.list()).toEqual([
		{
			scopeId: OptionalClaim.textScope.scopeId,
			definition: OptionalClaim.address(),
			key: contestedName,
			codec: 'stringId',
		},
	])
	expect([
		...catalog.actions(formatPluginDefinitionReference(OptionalClaim.address())),
	]).toHaveLength(1)
})

let pendingClaim: Perm.Context | undefined
let pendingClaimRelease: Promise<void>

@Plugin({ forkable: true })
class PendingClaim extends BasePlugin {
	static readonly numberScope = definePerm.scope(PendingClaim, 'permission.fixture.pending', Number)
	static readonly stringScope = definePerm.scope(PendingClaim, 'permission.fixture.pending', String)
	static readonly actionsDef = definePerm.actions(PendingClaim, {
		read: { action: 'report.read', description: 'Read reports', defaultEffect: 'allow' },
	})
	protected override async init() {
		const perm = this.ctx.service(Perm)
		const { read } = perm.registerActions(PendingClaim.actionsDef)
		const node = this.ctx.pluginInfo.nodeAddress
		if (node.variant === 'fork' && node.forkId === 'a-fork') {
			perm.registerScope(PendingClaim.stringScope)
			return
		}
		const context = event.with(perm.registerScope(PendingClaim.numberScope), 1)
		await expect(perm.can(read, context)).rejects.toMatchObject({ code: 'NOT_READY' })
		pendingClaim = context
		await pendingClaimRelease
	}
}

it('rejects a pending context until commit and releases a losing candidate key after conflict', async () => {
	const ready = Promise.withResolvers<void>()
	pendingClaimRelease = ready.promise
	await using host = await createServiceInternalTestHarness({
		services: [permissions({ mode: 'allow-all' })],
	})
	host.add(ReportFixture).start(ReportFixture)
	await host.commit()
	const reports = host.require(ReportFixture)
	const winner = host.fork(PendingClaim, 'a-fork')
	const loser = host.fork(PendingClaim, 'b-fork')
	host.start(winner).start(loser)
	const commit = host.commitAllowFail()
	try {
		await expect.poll(() => pendingClaim).toBeDefined()
		await expect(reports.perm.can(reports.handles.read, pendingClaim!)).rejects.toMatchObject({
			code: 'NOT_READY',
		})
	} finally {
		ready.resolve()
	}
	const result = await commit
	assertPluginLifecycleIssue(result, loser, {
		kind: 'start-failed',
		message: /conflicting types/i,
	})
	await expect(reports.perm.can(reports.handles.read, pendingClaim!)).rejects.toThrow(TypeError)
})

it('keeps cancellations independent when callers reuse scoped events', async () => {
	const observed: AbortSignal[] = []
	enginePlan = {
		allowed: true,
		async read(call) {
			observed.push(call.signal!)
			return true
		},
	}
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host.add([ReportFixture, EngineFixture]).start(ReportFixture).start(EngineFixture)
	await host.commit()
	const report = host.require(ReportFixture)
	const first = new AbortController()
	const other = new AbortController()
	const scoped = event.with(report.project, 'A')
	const incoming = scoped.withSignal(first.signal)
	const peer = scoped.withSignal(other.signal)
	for (const context of [incoming, peer, incoming])
		expect(await report.perm.can(report.handles.read, context)).toBe(true)
	const reason = new Error('first event stopped')
	first.abort(reason)
	expect(observed.map((signal) => signal.aborted)).toEqual([true, false, true])
	expect(observed[0]!.reason).toBe(reason)
	await expect(report.perm.can(report.handles.read, incoming)).rejects.toBe(reason)
	expect(await report.perm.can(report.handles.read, peer)).toBe(true)
})

it('uses resident decisions and views directly and rejects cancellation before or during reads', async () => {
	const controller = new AbortController()
	const context = event.withSignal(controller.signal)
	const decide = vi.fn((_action: PermissionEngine.Action, _context: Perm.Context) => false)
	const snapshot: PermissionEngine.View = {
		policyRevision: 2,
		expiresAt: null,
		isFresh: true,
		can: () => false,
	}
	const access = vi.fn((_context: Perm.Context) => snapshot)
	const read = vi.fn(async () => true)
	const view = vi.fn(() => ({ ...snapshot, can: () => true }))
	enginePlan = { allowed: true, cached: { can: decide, access }, read, view }
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host.add([ReportFixture, EngineFixture]).start(ReportFixture).start(EngineFixture)
	await host.commit()
	const { perm, handles } = host.require(ReportFixture)

	expect(await perm.can(handles.read, context)).toBe(false)
	expect(decide.mock.calls[0]![1]).toBe(context)
	decide.mockReturnValue(true)
	expect(await perm.can(handles.read, context)).toBe(true)
	const bound = await perm.access(context)
	expect(access.mock.calls[0]![0]).toBe(context)
	expect(bound.can(handles.read)).toBe(false)

	const duringRead = new AbortController()
	const inFlightReason = new Error('cancelled during synchronous read')
	decide.mockImplementationOnce(() => {
		duringRead.abort(inFlightReason)
		return true
	})
	await expect(perm.can(handles.read, event.withSignal(duringRead.signal))).rejects.toBe(
		inFlightReason,
	)

	const reason = new Error('cancelled before check')
	controller.abort(reason)
	expect(bound.isFresh).toBe(false)
	expect(() => bound.can(handles.read)).toThrow(reason)
	await expect(perm.can(handles.read, context)).rejects.toBe(reason)
	await expect(perm.access(context)).rejects.toBe(reason)
	expect(read).not.toHaveBeenCalled()
	expect(view).not.toHaveBeenCalled()
})

it('forwards a cache miss with the live composite signal and rejects asynchronous cache results', async () => {
	const controller = new AbortController()
	const context = event.withSignal(controller.signal)
	const read = vi.fn(async (_call: Perm.Context) => true)
	const decide = vi.fn<() => boolean | undefined>(() => undefined)
	const access = vi.fn<() => PermissionEngine.View | undefined>(() => undefined)
	enginePlan = { allowed: true, cached: { can: decide, access }, read }
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host.add([ReportFixture, EngineFixture]).start(ReportFixture).start(EngineFixture)
	await host.commit()
	const { perm, handles } = host.require(ReportFixture)
	expect(await perm.can(handles.read, context)).toBe(true)
	const fallback = await perm.access(context)
	expect(fallback.can(handles.read)).toBe(true)
	const forwarded = read.mock.calls[0]![0].signal!
	expect(forwarded).toBeInstanceOf(AbortSignal)
	expect(forwarded).not.toBe(controller.signal)
	// @ts-expect-error JavaScript providers can violate the synchronous read contract.
	decide.mockReturnValue(Promise.resolve(true))
	const foreignRejection = runInNewContext(
		'() => Promise.reject(new Error("invalid asynchronous view"))',
	) as () => Promise<never>
	// @ts-expect-error A provider from another realm can also violate the synchronous read contract.
	access.mockImplementation(foreignRejection)
	await expect(perm.can(handles.read, context)).rejects.toThrow(TypeError)
	await expect(perm.access(context)).rejects.toThrow(TypeError)
	expect(read).toHaveBeenCalledTimes(1)
	decide.mockReturnValue(undefined)
	const other = new AbortController()
	await perm.can(handles.read, event.withSignal(other.signal))
	const providerFirst = read.mock.calls[1]![0].signal!
	const reason = new Error('caller stopped')
	controller.abort(reason)
	host.stop(EngineFixture)
	await host.commit()
	expect(forwarded.reason).toBe(reason)
	expect(providerFirst.aborted).toBe(true)
	const stopped = providerFirst.reason
	other.abort(reason)
	expect(providerFirst.reason).toBe(stopped)
})

it('retries resident results when the catalog changes or the selected policy view expires', async () => {
	let registerDuringRead = true
	let rootPerm!: Perm
	const decide = vi.fn(() => {
		if (registerDuringRead) {
			registerDuringRead = false
			rootPerm.registerScope(definePerm.rootScope('reports.late', String))
			return true
		}
		return false
	})
	const current: PermissionEngine.View = {
		policyRevision: 2,
		expiresAt: null,
		isFresh: true,
		can: () => false,
	}
	const stale: PermissionEngine.View = { ...current, policyRevision: 1, isFresh: false }
	const access = vi.fn(() => current).mockReturnValueOnce(stale)
	enginePlan = { allowed: true, cached: { can: decide, access } }
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	rootPerm = host.ctx.service(Perm)
	host.add([ReportFixture, EngineFixture]).start(ReportFixture).start(EngineFixture)
	await host.commit()
	const { perm, handles } = host.require(ReportFixture)

	expect(await perm.can(handles.read, event)).toBe(false)
	expect(decide).toHaveBeenCalledTimes(2)

	const rebound = await perm.access(event)
	expect(rebound.policyRevision).toBe(2)
	expect(access).toHaveBeenCalledTimes(2)
	access.mockReturnValue(stale)
	await expect(perm.access(event)).rejects.toMatchObject({ code: 'POLICY_BUSY' })
})

it('denies offline addresses without binding a view and preserves NaN cancellation on cold reads', async () => {
	let decisions!: PermissionEngine.Decisions
	const cachedAccess = vi.fn(() => undefined)
	const coldAccess = vi.fn(() => ({
		policyRevision: 1,
		expiresAt: null,
		isFresh: true,
		can: () => true,
	}))
	const coldRead = vi.fn(async (call: Perm.Context) => {
		await Promise.resolve()
		call.signal?.throwIfAborted()
		return true
	})
	enginePlan = {
		allowed: true,
		cached: { can: () => undefined, access: cachedAccess },
		provide(bound) {
			decisions = bound
		},
		read: coldRead,
		view: coldAccess,
	}
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host.add([ReportFixture, EngineFixture]).start(ReportFixture).start(EngineFixture)
	await host.commit()
	const { perm, handles } = host.require(ReportFixture)

	expect(
		await decisions.can({ definition: ReportFixture.address(), action: 'report.offline' }, event),
	).toBe(false)
	expect(cachedAccess).not.toHaveBeenCalled()
	expect(coldAccess).not.toHaveBeenCalled()

	const mutable = {
		definition: { ...ReportFixture.address() },
		action: 'report.read',
	}
	const pendingMutable = decisions.can(mutable, event)
	mutable.action = 'report.offline'
	expect(await pendingMutable).toBe(true)

	const nanController = new AbortController()
	const pendingNan = perm.can(handles.read, event.withSignal(nanController.signal))
	nanController.abort(Number.NaN)
	const caughtNan = await pendingNan.then(
		(): unknown => undefined,
		(error: unknown) => error,
	)
	expect(Object.is(caughtNan, Number.NaN)).toBe(true)
})

it('admits the engine after commit, releases failed reservations, and drains the old instance before replacement', async () => {
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host.add(ReportFixture).start(ReportFixture)
	await host.commit()
	const reports = host.require(ReportFixture)
	const handle = reports.handles.export
	const context = event.with(reports.project, 'A')
	await expect(reports.perm.can(handle, context)).rejects.toMatchObject({ code: 'NOT_READY' })
	enginePlan = {
		allowed: true,
		provide() {
			throw new Error('engine open failed')
		},
	}
	host.add(EngineFixture).start(EngineFixture)
	const failed = await host.commitAllowFail()
	assertPluginLifecycleIssue(failed, EngineFixture, {
		kind: 'start-failed',
		message: 'engine open failed',
	})

	const ready = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const provided = Promise.withResolvers<PermissionEngine.Decisions>()
	let readSignal: AbortSignal | undefined
	const lifecycle: string[] = []
	enginePlan = {
		allowed: true,
		async provide(decisions) {
			provided.resolve(decisions)
			await ready.promise
		},
		async read(call) {
			if (call.subjectKey === 'job:hold') {
				readSignal = call.signal
				await release.promise
				lifecycle.push('old read settled')
				readSignal?.throwIfAborted()
			}
			return true
		},
		stop() {
			lifecycle.push('old engine stopped')
		},
	}
	host.start(EngineFixture)
	const start = host.commit()
	const decisions = await provided.promise
	const address = { definition: handle.definition, action: handle.action }
	try {
		await expect(decisions.access(context)).rejects.toMatchObject({ code: 'NOT_READY' })
		await expect(decisions.can(address, context)).rejects.toMatchObject({ code: 'NOT_READY' })
		await expect(reports.perm.can(handle, context)).rejects.toMatchObject({ code: 'NOT_READY' })
	} finally {
		ready.resolve()
		await start
	}
	host.add(DuplicateEngine).start(DuplicateEngine)
	const duplicate = await host.commitAllowFail()
	assertPluginLifecycleIssue(duplicate, DuplicateEngine, {
		kind: 'start-failed',
		message: /already reserved/i,
	})
	expect(duplicateActivated).toBe(false)
	await expect(reports.perm.can(handle, context)).resolves.toBe(true)
	const byAddress = await decisions.access(context)
	expect(byAddress.can(address)).toBe(true)
	const view = await reports.perm.access(context)
	expect(view.can(handle)).toBe(true)
	const pending = reports.perm.can(handle, createContext('job:hold')).then(
		(allowed) => ({ allowed }),
		(error: unknown) => ({ error }),
	)
	enginePlan = {
		allowed: false,
		provide() {
			lifecycle.push('new engine provided')
		},
	}
	host.remove(DuplicateEngine).restart(EngineFixture)
	const restart = host.commit()
	try {
		await expect.poll(() => readSignal?.aborted).toBe(true)
		expect(lifecycle).toEqual([])
		expect(view.isFresh).toBe(false)
		await expect(reports.perm.can(handle, context)).rejects.toMatchObject({ code: 'NOT_READY' })
	} finally {
		release.resolve()
		await restart
	}
	expect(lifecycle).toEqual(['old read settled', 'old engine stopped', 'new engine provided'])
	await expect(pending).resolves.toMatchObject({ error: { code: 'NOT_READY' } })
	const newView = await reports.perm.access(context)
	expect(newView.policyRevision).toBe(view.policyRevision)
	expect(newView.catalogRevision).toBe(view.catalogRevision)
	expect(newView.can(handle)).toBe(false)
	await expect(decisions.can(address, context)).rejects.toMatchObject({ code: 'NOT_READY' })
	await expect(decisions.access(context)).rejects.toMatchObject({ code: 'NOT_READY' })
	expect(() => byAddress.can(address)).toThrow(expect.objectContaining({ code: 'STALE_VIEW' }))
	expect(() => view.can(handle)).toThrow(expect.objectContaining({ code: 'STALE_VIEW' }))
	await expect(reports.perm.can(handle, context)).resolves.toBe(false)
})

const globalTenantScope = definePerm.rootScope('tenant', String)
const globalChannelScope = definePerm.rootScope('channel', Number)

@Plugin()
class DiscordProvider extends BasePlugin {
	static readonly perms = definePerm.plugin(DiscordProvider, {
		scopes: {
			channel: { key: 'channel', type: BigInt, description: 'Discord channel' },
			guild: { key: 'guild', type: BigInt },
		},
		actions: {
			send: {
				action: 'message.send',
				description: 'Send Discord message',
				defaultEffect: 'allow',
				scopes: ['channel', 'guild', globalTenantScope],
			},
			ban: {
				action: 'mod.ban',
				description: 'Ban Discord member',
				defaultEffect: 'deny',
				scopes: ['guild'],
			},
		},
	})
	readonly perm = this.ctx.service(Perm)
	readonly registered = this.perm.register(DiscordProvider.perms)
}

@Plugin()
class SlackProvider extends BasePlugin {
	static readonly perms = definePerm.plugin(SlackProvider, {
		scopes: {
			channel: { key: 'channel', type: String, description: 'Slack channel' },
		},
		actions: {
			post: {
				action: 'message.post',
				description: 'Post Slack message',
				defaultEffect: 'deny',
				scopes: ['channel', DiscordProvider.perms.scopes.guild],
			},
		},
	})
	readonly perm = this.ctx.service(Perm)
	readonly registered = this.perm.register(SlackProvider.perms)
}

@Plugin()
class CrossPluginConsumer extends BasePlugin {
	static readonly perms = definePerm.plugin(CrossPluginConsumer, {
		actions: {
			relay: {
				action: 'bridge.relay',
				description: 'Relay messages',
				defaultEffect: 'allow',
			},
		},
	})
	readonly perm = this.ctx.service(Perm)
	readonly registered = this.perm.register(CrossPluginConsumer.perms)
	readonly guardedRelay = this.perm.protect({
		action: this.registered.actions.relay,
		scope: { key: DiscordProvider.perms.scopes.channel, fromInput: 'channelId' },
		execute: ({ channelId }: { channelId: bigint }) => Result.ok(channelId),
	})
}

it('isolates identical local scope keys across plugins and host root with distinct scopeIds and ordinals', async () => {
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	const rootChannel = host.ctx.service(Perm).registerScope(globalChannelScope)
	host.add([EngineFixture, DiscordProvider, SlackProvider])
	host.start(EngineFixture).start(DiscordProvider).start(SlackProvider)
	await host.commit()

	const catalog = host.require(EngineFixture).slot.catalog
	const discord = host.require(DiscordProvider)
	const slack = host.require(SlackProvider)

	const discordChannelEntry = catalog.scopes.scope(DiscordProvider.perms.scopes.channel.scopeId)
	const slackChannelEntry = catalog.scopes.scope(SlackProvider.perms.scopes.channel.scopeId)
	const rootChannelEntry = catalog.scopes.scope('channel')

	expect(discordChannelEntry).toBeDefined()
	expect(slackChannelEntry).toBeDefined()
	expect(rootChannelEntry).toBeDefined()
	expect(discordChannelEntry!.codec.name).toBe('bigintId')
	expect(slackChannelEntry!.codec.name).toBe('stringId')
	expect(rootChannelEntry!.codec.name).toBe('integerId')
	expect(
		new Set([discordChannelEntry!.ordinal, slackChannelEntry!.ordinal, rootChannelEntry!.ordinal])
			.size,
	).toBe(3)
	expect(discordChannelEntry!.scopeId).not.toBe(slackChannelEntry!.scopeId)
	expect(discordChannelEntry!.scopeId).not.toBe(rootChannelEntry!.scopeId)

	// Verify canonical action.scopes includes both local plugin scopes and external scopes.
	const sendAction = catalog.action(
		formatPluginDefinitionReference(DiscordProvider.address()),
		'message.send',
	)
	expect(sendAction?.scopes).toEqual([
		DiscordProvider.perms.scopes.channel.scopeId,
		DiscordProvider.perms.scopes.guild.scopeId,
		'tenant',
	])
	const postAction = catalog.action(
		formatPluginDefinitionReference(SlackProvider.address()),
		'message.post',
	)
	expect(postAction?.scopes).toEqual([
		SlackProvider.perms.scopes.channel.scopeId,
		DiscordProvider.perms.scopes.guild.scopeId,
	])

	// All three 'channel' scopes coexist independently in one context and one selector.
	const ctx = createContext('user:alice', {
		scopes: [
			discord.registered.scopes.channel.of(1001n),
			slack.registered.scopes.channel.of('C-general'),
			rootChannel.of(42),
		],
	})
	expect(ctx.get(DiscordProvider.perms.scopes.channel)).toBe(1001n)
	expect(ctx.get(SlackProvider.perms.scopes.channel)).toBe('C-general')
	expect(ctx.get(globalChannelScope)).toBe(42)

	const values = catalog.scopes.contextValues(ctx)
	expect(values.get(discordChannelEntry!.ordinal)).toBe(1001n)
	expect(values.get(slackChannelEntry!.ordinal)).toBe('C-general')
	expect(values.get(rootChannelEntry!.ordinal)).toBe(42)

	const selector = allOf(
		DiscordProvider.perms.scopes.channel.eq(1001n),
		SlackProvider.perms.scopes.channel.eq('C-general'),
		globalChannelScope.oneOf([42, 99]),
	)
	const dto = catalog.scopes.serialize(selector)
	expect(dto).toHaveLength(3)
	expect(catalog.scopes.serialize(catalog.scopes.selectorFromDto(dto))).toEqual(dto)
})

let ownershipProbeErrors: Record<string, unknown> = {}

@Plugin()
class OwnershipProbe extends BasePlugin {
	protected override init() {
		const perm = this.ctx.service(Perm)
		try {
			perm.registerScope(globalTenantScope)
		} catch (error) {
			ownershipProbeErrors.pluginRegisterRootScope = error
		}
		try {
			perm.registerScope(DiscordProvider.perms.scopes.channel)
		} catch (error) {
			ownershipProbeErrors.pluginRegisterForeignScope = error
		}
		try {
			perm.registerScopes(DiscordProvider.perms.scopes)
		} catch (error) {
			ownershipProbeErrors.pluginRegisterForeignScopes = error
		}
		try {
			perm.registerActions(DiscordProvider.perms.actions)
		} catch (error) {
			ownershipProbeErrors.pluginRegisterForeignActions = error
		}
		try {
			perm.register(DiscordProvider.perms)
		} catch (error) {
			ownershipProbeErrors.pluginRegisterForeignDecl = error
		}
		try {
			perm.protect({
				action: DiscordProvider.perms.actions.send as never,
				execute: () => Result.ok('no'),
			})
		} catch (error) {
			ownershipProbeErrors.protectWithActionDef = error
		}
	}
}

it('enforces ownership boundaries on scope, action, declaration, and protect registration', async () => {
	ownershipProbeErrors = {}

	await using host = await createServiceInternalTestHarness({
		services: [permissions({ mode: 'allow-all' })],
	})
	expect(() => host.ctx.service(Perm).registerScope(DiscordProvider.perms.scopes.channel)).toThrow(
		/Host root cannot register plugin-owned scope/,
	)

	host.add([DiscordProvider, OwnershipProbe]).start(DiscordProvider).start(OwnershipProbe)
	await host.commit()

	expect(ownershipProbeErrors.pluginRegisterRootScope).toBeInstanceOf(TypeError)
	expect(ownershipProbeErrors.pluginRegisterForeignScope).toBeInstanceOf(TypeError)
	expect(ownershipProbeErrors.pluginRegisterForeignScopes).toBeInstanceOf(TypeError)
	expect(ownershipProbeErrors.pluginRegisterForeignActions).toBeInstanceOf(TypeError)
	expect(ownershipProbeErrors.pluginRegisterForeignDecl).toBeInstanceOf(TypeError)
	expect(ownershipProbeErrors.protectWithActionDef).toBeInstanceOf(TypeError)
})

it('supports hot-path cross-plugin checks via static ActionDef and foreign Handle and fails closed when provider stops', async () => {
	let activeCatalog!: PermissionEngine.Catalog
	const allowedChannel = 1001n
	const decide = (action: PermissionEngine.Action, context: Perm.Context): boolean => {
		const entry = activeCatalog.scopes.scope(DiscordProvider.perms.scopes.channel.scopeId)
		const channelVal = entry
			? activeCatalog.scopes.contextValues(context).get(entry.ordinal)
			: undefined
		if (action.action === 'message.send') return channelVal === allowedChannel
		if (action.action === 'mod.ban') return context.subjectKey === 'user:admin'
		if (action.action === 'bridge.relay') return channelVal === allowedChannel
		return false
	}

	enginePlan = {
		allowed: false,
		cached: {
			can: (action, context) => decide(action, context),
			access: (context) => ({
				policyRevision: 1,
				expiresAt: null,
				isFresh: true,
				can: (action) => decide(action, context),
			}),
		},
		read: async () => {
			throw new Error('cached path should serve cross-plugin reads')
		},
	}

	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host.add([EngineFixture, DiscordProvider, SlackProvider, CrossPluginConsumer])
	host.start(EngineFixture).start(DiscordProvider).start(CrossPluginConsumer)
	await host.commit()

	const engine = host.require(EngineFixture)
	activeCatalog = engine.slot.catalog
	const discord = host.require(DiscordProvider)
	const consumer = host.require(CrossPluginConsumer)

	// Consumer builds context using static ScopeDef without registering any scope itself.
	const okCtx = createContext('user:alice', {
		scopes: [
			DiscordProvider.perms.scopes.channel.of(1001n),
			// Slack is NOT started: its static scope is silently omitted (fail-closed) without crashing.
			SlackProvider.perms.scopes.channel.of('C-offline'),
		],
	})
	const wrongChannelCtx = createContext('user:alice', {
		scopes: [DiscordProvider.perms.scopes.channel.of(2002n)],
	})
	const adminCtx = createContext('user:admin', {
		scopes: [DiscordProvider.perms.scopes.channel.of(1001n)],
	})

	// Unregistered scope selector cannot be serialized against committed catalog.
	expect(() =>
		activeCatalog.scopes.serialize(SlackProvider.perms.scopes.channel.eq('C-offline')),
	).toThrow(/Unknown permission scope/)

	// Cross-plugin perm.can via static ActionDef and foreign Handle.
	await expect(consumer.perm.can(DiscordProvider.perms.actions.send, okCtx)).resolves.toBe(true)
	await expect(
		consumer.perm.can(DiscordProvider.perms.actions.send, wrongChannelCtx),
	).resolves.toBe(false)
	await expect(consumer.perm.can(DiscordProvider.perms.actions.ban, okCtx)).resolves.toBe(false)
	await expect(consumer.perm.can(DiscordProvider.perms.actions.ban, adminCtx)).resolves.toBe(true)
	await expect(consumer.perm.can(discord.registered.actions.send, okCtx)).resolves.toBe(true)
	// Offline provider (Slack not started) -> fail-closed false, never throws!
	await expect(consumer.perm.can(SlackProvider.perms.actions.post, okCtx)).resolves.toBe(false)

	// Cross-plugin Perm.access batch checks.
	const view = await consumer.perm.access(okCtx)
	expect(view.can(DiscordProvider.perms.actions.send)).toBe(true)
	expect(view.can(DiscordProvider.perms.actions.ban)).toBe(false)
	expect(view.can(SlackProvider.perms.actions.post)).toBe(false)
	expect(
		view.checkMany([
			consumer.registered.actions.relay,
			DiscordProvider.perms.actions.send,
			DiscordProvider.perms.actions.ban,
			SlackProvider.perms.actions.post,
		]),
	).toEqual([true, true, false, false])
	expect(
		view.filterAllowed(['send', 'ban', 'post'] as const, (item) =>
			item === 'post' ? SlackProvider.perms.actions.post : DiscordProvider.perms.actions[item],
		),
	).toEqual(['send'])

	// Protected operation using static external ScopeDef as scope.key.
	expect(
		await consumer.guardedRelay.execute({ channelId: 1001n }, createContext('user:alice')),
	).toEqual(Result.ok(1001n))
	expect(
		await consumer.guardedRelay.execute({ channelId: 2002n }, createContext('user:alice')),
	).toMatchObject({ status: 'error', error: { code: 'FORBIDDEN' } })

	// Stop DiscordProvider: cross-plugin checks fail closed (false), never throw!
	host.stop(DiscordProvider)
	await host.commit()
	activeCatalog = engine.slot.catalog
	await expect(consumer.perm.can(DiscordProvider.perms.actions.send, okCtx)).resolves.toBe(false)
	await expect(consumer.perm.can(discord.registered.actions.send, okCtx)).resolves.toBe(false)
	const offlineView = await consumer.perm.access(okCtx)
	expect(offlineView.can(DiscordProvider.perms.actions.send)).toBe(false)

	// Restart DiscordProvider: new catalogRevision resolves cleanly again!
	host.start(DiscordProvider)
	await host.commit()
	activeCatalog = engine.slot.catalog
	await expect(consumer.perm.can(DiscordProvider.perms.actions.send, okCtx)).resolves.toBe(true)
})
