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
	createContext,
	definePerm,
	Perm,
	PermissionEngine,
	permissions,
} from '@pluxel/services/permissions'
import { afterEach, expect, it, vi } from 'vitest'

const PermRef = defineServiceRef<Perm>()
const reportsProject = definePerm.scope('reports.project', String)
const reportsChannel = definePerm.scope('reports.channel', BigInt)
const reportActions = definePerm.actions({
	read: { action: 'report.read', description: 'Read reports', defaultEffect: 'allow' },
	export: { action: 'report.export', description: 'Export reports', defaultEffect: 'deny' },
})
const event = createContext('discord:42')

class ReportPart extends PluginPart<ReportFixture> {
	readonly perm = this.ctx.service(Perm)
	readonly handles = this.perm.registerActions(reportActions)
}

@Plugin({ forkable: true })
class ReportFixture extends BasePlugin {
	readonly perm = this.ctx.service(Perm)
	readonly handles = this.perm.registerActions(reportActions)
	readonly project = this.perm.registerScope(reportsProject)
	readonly part = this.parts.use(ReportPart)

	async invoke(handle: Perm.Handle, context: Perm.Context) {
		return {
			caller: this.ctx.caller,
			allowed: await this.ctx.service(Perm).can(handle, context),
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
	readonly channel = this.ctx.service(PermRef)?.registerScope(reportsChannel)

	channelId(context: Perm.Context) {
		return this.channel && context.get(this.channel)
	}
}

interface EnginePlan {
	readonly allowed: boolean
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

	expect(() => view.canAll([exportReport, foreign])).toThrow(TypeError)
	expect(() => view.canAny([read, foreign])).toThrow(TypeError)
	const missing = Array<Perm.Handle>(1)
	expect(() => view.canAll(missing)).toThrow(TypeError)
	expect(() => view.canAny(missing)).toThrow(TypeError)
	expect(() => view.checkMany(missing)).toThrow(TypeError)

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
	let now = Date.now()
	using _clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
	supplied = { ...valid, expiresAt: now + 1 }
	const view = await perm.access(event)
	now++
	expect(view.isFresh).toBe(false)
	expect(() => view.can(handles.read)).toThrow(expect.objectContaining({ code: 'STALE_VIEW' }))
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
	await expect(caller.reports.invoke(westReport.handles.export, context)).rejects.toThrow(TypeError)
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
	await expect(westReport.perm.can(handle, context)).rejects.toThrow(TypeError)
	const reason = new Error('cancelled after owner shutdown')
	await expect(
		eastReport.perm.can(handle, context.withSignal(AbortSignal.abort(reason))),
	).rejects.toBe(reason)

	host.start(east)
	await host.commit()
	const restarted = host.require(east)
	expect(restarted.project).toBe(eastReport.project)
	await expect(restarted.perm.can(handle, context)).rejects.toThrow(TypeError)
	await expect(restarted.perm.can(restarted.handles.export, context)).resolves.toBe(true)
})

const contestedName = 'permission.fixture.contested'
const contestedText = definePerm.scope(contestedName, String)
const contestedInteger = definePerm.scope(contestedName, Number)
const rootDuringPreparation = definePerm.scope('permission.fixture.during-prepare', String)
const initFailureScope = definePerm.scope('permission.fixture.init-rejected', String)
const hookFailureScope = definePerm.scope('permission.fixture.hook-rejected', String)
let initFailureContext: Perm.Context | undefined
let hookFailureContext: Perm.Context | undefined

@Plugin()
class TextClaim extends BasePlugin {
	readonly perm = this.ctx.service(Perm)
	readonly key = this.perm.registerScope(contestedText)
	readonly actions = this.perm.registerActions(reportActions)
}

@Plugin()
class IntegerClaim extends BasePlugin {
	readonly perm = this.ctx.service(Perm)
	readonly key = this.perm.registerScope(contestedInteger)
	readonly actions = this.perm.registerActions(reportActions)
}

@Plugin()
class InitRejected extends BasePlugin {
	protected override init() {
		const perm = this.ctx.service(Perm)
		perm.registerActions(reportActions)
		initFailureContext = event.with(perm.registerScope(initFailureScope), 'rejected')
		throw new Error('fixture init rejected')
	}
}

@Plugin()
class HookRejected extends BasePlugin {
	protected override init() {
		const perm = this.ctx.service(Perm)
		perm.registerActions(reportActions)
		hookFailureContext = event.with(perm.registerScope(hookFailureScope), 'rejected')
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
	const textFirst =
		comparePluginNodeAddress(TextClaim.nodeAddress(), IntegerClaim.nodeAddress()) < 0
	const first = textFirst ? TextClaim : IntegerClaim
	const second = textFirst ? IntegerClaim : TextClaim
	let rootKey: Perm.ScopeKey<string> | undefined
	let rootConflict: unknown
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
						pluginDefinitionAddressEqual(pluginInfo.definitionAddress, first.address()),
					)
				)
					return
				const perm = root.service(Perm)
				try {
					if (first === TextClaim) perm.registerScope(contestedInteger)
					else perm.registerScope(contestedText)
				} catch (error) {
					rootConflict = error
				}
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
	host.add([second, first, HookRejected, InitRejected])
	for (const candidate of [second, first, HookRejected, InitRejected]) host.start(candidate)
	const summary = await host.commitAllowFail()
	assertPluginLifecycleIssue(summary, second, {
		kind: 'start-failed',
		message: /conflicting types/i,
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
	expect(rootConflict).toBeInstanceOf(TypeError)
	expect(duringPrepare?.catalogRevision).toBe(before.catalogRevision + 1)
	expect(duringPrepare?.scopes.list().map(({ key }) => key)).toEqual([rootDuringPreparation.key])
	const committed = engine.slot.catalog
	expect(committed.catalogRevision).toBe(before.catalogRevision + 2)
	expect(
		committed.scopes
			.list()
			.map(({ key }) => key)
			.sort(),
	).toEqual([contestedName, rootDuringPreparation.key].sort())
	const committedActions = [...committed.actions()]
	expect(
		committedActions.map(({ definition }) => formatPluginDefinitionReference(definition)),
	).toEqual([
		formatPluginDefinitionReference(first.address()),
		formatPluginDefinitionReference(first.address()),
	])
	expect(host.ctx.service(Perm).registerScope(rootDuringPreparation)).toBe(rootKey)
	expect(engine.slot.catalog).toBe(committed)
	expect(() => initFailureContext!.toScopes()).toThrow(TypeError)
	expect(() => hookFailureContext!.toScopes()).toThrow(TypeError)
	expect(
		host.ctx.service(Perm).registerScope(definePerm.scope(hookFailureScope.key, Number)).key,
	).toBe(hookFailureScope.key)
})

const HookRejectedRef = definePluginRef<HookRejected>()
const observedOptionalProvider: boolean[] = []

@Plugin()
class OptionalClaim extends BasePlugin {
	protected override init() {
		const provider = this.plugins.optional(HookRejectedRef)
		observedOptionalProvider.push(provider !== undefined)
		const perm = this.ctx.service(Perm)
		if (provider) perm.registerScope(contestedText)
		else perm.registerScope(contestedInteger)
		perm.registerActions(reportActions)
	}
}

it('keeps earlier surviving contributions when an optional consumer returns for a second settlement', async () => {
	observedOptionalProvider.length = 0
	await using host = await createServiceInternalTestHarness({ services: [permissions(), vetoHook] })
	host.add([EngineFixture, HookRejected, TextClaim, OptionalClaim])
	for (const plugin of [EngineFixture, HookRejected, TextClaim, OptionalClaim]) host.start(plugin)
	const summary = await host.commitAllowFail()
	expect(observedOptionalProvider).toEqual([true, false])
	assertPluginLifecycleIssue(summary, OptionalClaim, {
		kind: 'start-failed',
		message: /conflicting types/i,
	})
	expect(host.isRunning(TextClaim)).toBe(true)
	const catalog = host.require(EngineFixture).slot.catalog
	expect(catalog.catalogRevision).toBe(1)
	expect(catalog.scopes.list()).toEqual([{ key: contestedName, codec: 'stringId' }])
	expect([...catalog.actions(formatPluginDefinitionReference(OptionalClaim.address()))]).toEqual([])
})

const preSettlementClaim = definePerm.scope('permission.fixture.root-race', Number)
let pendingClaim: Perm.Context | undefined
let pendingClaimRelease: Promise<void>

@Plugin()
class PendingClaim extends BasePlugin {
	protected override async init() {
		const perm = this.ctx.service(Perm)
		const { read } = perm.registerActions(reportActions)
		const context = event.with(perm.registerScope(preSettlementClaim), 1)
		await expect(perm.can(read, context)).rejects.toMatchObject({ code: 'NOT_READY' })
		pendingClaim = context
		await pendingClaimRelease
	}
}

it('rejects a pending context until commit and releases a losing candidate key after root registration', async () => {
	const ready = Promise.withResolvers<void>()
	pendingClaimRelease = ready.promise
	await using host = await createServiceInternalTestHarness({
		services: [permissions({ mode: 'allow-all' })],
	})
	host.add(ReportFixture).start(ReportFixture)
	await host.commit()
	const reports = host.require(ReportFixture)
	host.add(PendingClaim).start(PendingClaim)
	const commit = host.commitAllowFail()
	try {
		await expect.poll(() => pendingClaim).toBeDefined()
		await expect(reports.perm.can(reports.handles.read, pendingClaim!)).rejects.toMatchObject({
			code: 'NOT_READY',
		})
		const rootKey = host.ctx
			.service(Perm)
			.registerScope(definePerm.scope(preSettlementClaim.key, String))
		await expect(reports.perm.can(reports.handles.read, event.with(rootKey, 'root'))).resolves.toBe(
			true,
		)
	} finally {
		ready.resolve()
	}
	const failed = await commit
	assertPluginLifecycleIssue(failed, PendingClaim, {
		kind: 'start-failed',
		message: /conflicting types/i,
	})
	await expect(reports.perm.can(reports.handles.read, pendingClaim!)).rejects.toThrow(TypeError)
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
