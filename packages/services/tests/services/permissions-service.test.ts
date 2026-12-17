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
	PLUXEL_SPEC,
	type PluginInit,
} from '@pluxel/core'
import { assertPluginLifecycleIssue } from '@pluxel/core/internal/test'
import { defineHostService } from '@pluxel/host'
import {
	createServiceInternalTestHarness,
	type ServiceInternalTestHarness,
} from '@pluxel/services/internal/test'
import {
	allOfScopes,
	createPermContext,
	definePluginPermissions,
	defineRootPermissionScope,
	formatPermissionScopeId,
	Perm,
	PermissionEngine,
	permissions,
} from '@pluxel/services/permissions'
import { Result, TaggedError } from '@pluxel/core/better-result'
import { lowerTestReplacement } from '@pluxel/test/unsafe'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const PermRef = defineServiceRef<Perm>()
const event = createPermContext('discord:42')

class ReportPart extends PluginPart<ReportFixture> {
	readonly perm = this.ctx.service(Perm)
}

const ReportFixtureRef = definePluginRef<ReportFixture>()

@Plugin()
class ReportFixture extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
	static readonly perms = definePluginPermissions(ReportFixtureRef, {
		scopes: {
			'reports.project': { type: String },
		},
		actions: {
			'report.read': {
				description: 'Read reports',
				defaultEffect: 'allow',
				scopes: ['reports.project'],
			},
			'report.export': {
				description: 'Export reports',
				defaultEffect: 'deny',
				scopes: ['reports.project'],
			},
		},
	})
	readonly perm = this.ctx.service(Perm)
	readonly project = ReportFixture.perms.scopes['reports.project']
	readonly part = this.$use.part(ReportPart)

	protected override init() {
		this.perm.register(ReportFixture.perms)
	}

	async invoke(target: Perm.Action, context: Perm.Context) {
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

const AuditFixtureRef = definePluginRef<AuditFixture>()

@Plugin()
class AuditFixture extends BasePlugin {
	static readonly perms = definePluginPermissions(AuditFixtureRef, {
		scopes: { 'reports.channel': { type: BigInt } },
	})
	protected override init() {
		this.ctx.service(PermRef)?.register(AuditFixture.perms)
	}

	channelId(context: Perm.Context) {
		return context.get(AuditFixture.perms.scopes['reports.channel'])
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

let sharedAsyncPlan: EnginePlan = defaultEngine

@Plugin()
class SharedAsyncEngine extends BasePlugin {
	protected override init() {
		this.ctx.service(PermissionEngine).provide({
			can: async (_action, context) =>
				sharedAsyncPlan.read ? sharedAsyncPlan.read(context) : sharedAsyncPlan.allowed,
			access: async () =>
				sharedAsyncPlan.view
					? sharedAsyncPlan.view()
					: {
							policyRevision: 1,
							expiresAt: null,
							isFresh: true,
							can: (action) =>
								sharedAsyncPlan.viewCan ? sharedAsyncPlan.viewCan(action) : sharedAsyncPlan.allowed,
						},
		})
	}
}

let sharedCachedPlan: EnginePlan = defaultEngine
let sharedCachedDecisions!: PermissionEngine.Decisions

@Plugin()
class SharedCachedEngine extends BasePlugin {
	protected override init() {
		sharedCachedDecisions = this.ctx.service(PermissionEngine).provide({
			cached: {
				can: (action, context) => sharedCachedPlan.cached?.can?.(action, context),
				access: (context) => sharedCachedPlan.cached?.access?.(context),
			},
			can: async (_action, context) =>
				sharedCachedPlan.read ? sharedCachedPlan.read(context) : sharedCachedPlan.allowed,
			access: async () =>
				sharedCachedPlan.view
					? sharedCachedPlan.view()
					: {
							policyRevision: 1,
							expiresAt: null,
							isFresh: true,
							can: (action) =>
								sharedCachedPlan.viewCan
									? sharedCachedPlan.viewCan(action)
									: sharedCachedPlan.allowed,
						},
		})
	}
}

afterEach(() => {
	enginePlan = defaultEngine
	sharedAsyncPlan = defaultEngine
	sharedCachedPlan = defaultEngine
	duplicateActivated = false
	pendingClaim = undefined
})

it('keeps required lookup strict and an optional audit usable without permissions', async () => {
	await using host = await createServiceInternalTestHarness({ services: [] })
	// @ts-expect-error Perm is owner-only and unavailable on RootContext.
	expect(() => host.ctx.service(Perm)).toThrow(
		expect.objectContaining({ code: 'context_service_access_denied' }),
	)
	// @ts-expect-error Perm is owner-only and unavailable on RootContext.
	expect(() => host.ctx.service(PermRef)).toThrow(
		expect.objectContaining({ code: 'context_service_access_denied' }),
	)
	host.add([AuditFixture, ReportFixture]).start(AuditFixture).start(ReportFixture)
	const failed = await host.commitAllowFail()
	const issue = assertPluginLifecycleIssue(failed, ReportFixture, { kind: 'resolve_failed' })
	expect(issue.error?.name).toBe('ContextServiceMissingError')
	expect(host.require(AuditFixture).channelId(event)).toBeUndefined()
})

it.each([
	[{ mode: 'allow-all' }, true],
	[{ mode: 'default-effect', superSubjects: ['job:administrator'] }, false],
] as const)('evaluates %j with only the root directory installed', async (options, allowed) => {
	await using host = await createServiceInternalTestHarness({ services: [permissions(options)] })
	// @ts-expect-error Perm is owner-only and unavailable on RootContext.
	expect(() => host.ctx.service(Perm)).toThrow(
		expect.objectContaining({ code: 'context_service_access_denied' }),
	)
	host.add([ReportFixture, AuditFixture]).start(ReportFixture).start(AuditFixture)
	await host.commit()
	const report = host.require(ReportFixture)
	const audit = host.require(AuditFixture)
	expect(report.ctx.service(PermRef)).toBe(report.perm)
	expect(() => report.ctx.service(PermissionEngine)).toThrow(ContextServiceMissingError)
	const context = event.with(
		report.project.of('A'),
		AuditFixture.perms.scopes['reports.channel'].of(7n),
	)
	expect(audit.channelId(context)).toBe(7n)
	await expect(
		report.perm.can(ReportFixture.perms.actions['report.export'], context),
	).resolves.toBe(allowed)
	await expect(
		report.perm.can(
			ReportFixture.perms.actions['report.export'],
			createPermContext('job:administrator'),
		),
	).resolves.toBe(true)
	const view = await report.perm.access(context)
	expect(view.subjectKey).toBe('discord:42')
	expect(view.expiresAt).toBeNull()
	expect(
		view.checkMany([
			ReportFixture.perms.actions['report.read'],
			ReportFixture.perms.actions['report.export'],
		]),
	).toEqual([true, allowed])
	expect(
		view.canAll([
			ReportFixture.perms.actions['report.read'],
			ReportFixture.perms.actions['report.export'],
		]),
	).toBe(allowed)
	expect(
		view.canAny([
			ReportFixture.perms.actions['report.read'],
			ReportFixture.perms.actions['report.export'],
		]),
	).toBe(true)
	expect(
		view.filterAllowed(
			['report.read', 'report.export'] as const,
			(action) => ReportFixture.perms.actions[action],
		),
	).toEqual(allowed ? ['report.read', 'report.export'] : ['report.read'])
})

it('validates every batch action while short-circuiting policy decisions', async () => {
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
	const { 'report.read': read, 'report.export': exportReport } = ReportFixture.perms.actions
	const view = await report.perm.access(event)

	expect(view.canAll([])).toBe(true)
	expect(view.canAny([])).toBe(false)
	expect(view.canAll([exportReport, read])).toBe(false)
	expect(view.canAny([read, exportReport])).toBe(true)
	expect(evaluated).toEqual([exportReport.action, read.action])

	const forged = { ...read } as Perm.Action
	expect(() => view.canAll([exportReport, forged])).toThrow(TypeError)
	expect(() => view.canAny([read, forged])).toThrow(TypeError)
	const missing = Array<Perm.Action>(1)
	expect(() => view.canAll(missing)).toThrow(TypeError)
	expect(() => view.canAny(missing)).toThrow(TypeError)
	expect(() => view.checkMany(missing)).toThrow(TypeError)
	const inherited = Array<Perm.Action>(1)
	Object.setPrototypeOf(inherited, [read])
	expect(() => view.checkMany(inherited)).toThrow('Missing permission action at index 0')
	const own = Array<Perm.Action>(1)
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

describe('async provider evaluation (shared harness)', () => {
	let host: ServiceInternalTestHarness
	let report: ReportFixture

	beforeAll(async () => {
		host = await createServiceInternalTestHarness({ services: [permissions()] })
		host.add([SharedAsyncEngine, ReportFixture]).start(SharedAsyncEngine).start(ReportFixture)
		await host.commit()
		report = host.require(ReportFixture)
	})

	afterAll(async () => {
		await host?.dispose()
	})

	it('distinguishes denial, invalid decisions and provider errors in single and snapshot checks', async () => {
		let decide = () => false
		sharedAsyncPlan = {
			get allowed() {
				return decide()
			},
		}
		const handle = ReportFixture.perms.actions['report.read']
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
		sharedAsyncPlan = { allowed: true, view: () => supplied as PermissionEngine.View }
		const { perm } = report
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
		expect(() => view.can(ReportFixture.perms.actions['report.read'])).toThrow(
			expect.objectContaining({ reason: 'stale_view' }),
		)
	})

	it('checks cancellation, freshness, and deadline before invoking the provider view and across user callbacks', async () => {
		let now = 100
		using _clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
		let fresh = true
		let policyRevision = 1
		const decide = vi.fn(() => true)
		sharedAsyncPlan = {
			allowed: true,
			view: () => {
				const revision = policyRevision
				return {
					policyRevision: revision,
					expiresAt: 101,
					get isFresh() {
						return fresh && revision === policyRevision
					},
					can: decide,
				}
			},
		}
		const { perm } = report

		const controller = new AbortController()
		const reason = new Error('cancelled before check')
		const cancelled = await perm.access(event.withSignal(controller.signal))
		expect(cancelled.can(ReportFixture.perms.actions['report.read'])).toBe(true)
		controller.abort(reason)
		expect(cancelled.isFresh).toBe(false)
		expect(() => cancelled.can(ReportFixture.perms.actions['report.read'])).toThrow(reason)
		expect(decide).toHaveBeenCalledTimes(1)

		const view = await perm.access(event)
		expect(view.can(ReportFixture.perms.actions['report.read'])).toBe(true)
		fresh = false
		expect(view.isFresh).toBe(false)
		expect(() => view.can(ReportFixture.perms.actions['report.read'])).toThrow(
			expect.objectContaining({ reason: 'stale_view' }),
		)
		expect(decide).toHaveBeenCalledTimes(2)

		fresh = true
		const timed = await perm.access(event)
		expect(timed.can(ReportFixture.perms.actions['report.read'])).toBe(true)
		now = 101
		expect(timed.isFresh).toBe(false)
		expect(() => timed.can(ReportFixture.perms.actions['report.read'])).toThrow(
			expect.objectContaining({ reason: 'stale_view' }),
		)
		expect(decide).toHaveBeenCalledTimes(3)

		now = 100
		const batch = await perm.access(event)
		expect(() =>
			batch.filterAllowed([ReportFixture.perms.actions['report.read']], (handle) => {
				policyRevision++
				return handle
			}),
		).toThrow(expect.objectContaining({ reason: 'stale_view' }))

		const getterView = await perm.access(event)
		const getterBatch = [ReportFixture.perms.actions['report.read']]
		Object.defineProperty(getterBatch, 0, {
			get() {
				policyRevision++
				return ReportFixture.perms.actions['report.read']
			},
		})
		expect(() => getterView.checkMany(getterBatch)).toThrow(
			expect.objectContaining({ reason: 'stale_view' }),
		)
	})

	it('observes policy changes and NaN cancellation during view binding and freshness reads', async () => {
		let onFresh: (() => void) | undefined
		let policyRevision = 1
		const read = vi.fn(() => {
			const revision = policyRevision
			return {
				policyRevision: revision,
				expiresAt: null,
				get isFresh() {
					const callback = onFresh
					onFresh = undefined
					callback?.()
					return revision === policyRevision
				},
				can: () => true,
			}
		})
		sharedAsyncPlan = { allowed: true, view: read }
		const { perm } = report
		onFresh = () => {
			policyRevision++
		}
		const view = await perm.access(event)
		expect(view.isFresh).toBe(true)
		expect(view.policyRevision).toBe(2)
		expect(read).toHaveBeenCalledTimes(2)

		const controller = new AbortController()
		const context = event.withSignal(controller.signal)
		const cancellable = await perm.access(context)
		controller.abort(Number.NaN)
		expect(cancellable.isFresh).toBe(false)
		let caught: unknown
		try {
			cancellable.can(ReportFixture.perms.actions['report.read'])
		} catch (error) {
			caught = error
		}
		expect(Object.is(caught, Number.NaN)).toBe(true)

		const duringBinding = new AbortController()
		const reason = new Error('cancelled by provider freshness')
		onFresh = () => duringBinding.abort(reason)
		await expect(perm.access(event.withSignal(duringBinding.signal))).rejects.toBe(reason)
	})

	it('keeps cancellations independent when callers reuse scoped events', async () => {
		const observed: AbortSignal[] = []
		sharedAsyncPlan = {
			allowed: true,
			async read(call) {
				observed.push(call.signal!)
				return true
			},
		}
		const first = new AbortController()
		const other = new AbortController()
		const scoped = event.with(report.project, 'A')
		const incoming = scoped.withSignal(first.signal)
		const peer = scoped.withSignal(other.signal)
		for (const context of [incoming, peer, incoming])
			expect(await report.perm.can(ReportFixture.perms.actions['report.read'], context)).toBe(true)
		const reason = new Error('first event stopped')
		first.abort(reason)
		expect(observed.map((signal) => signal.aborted)).toEqual([true, false, true])
		expect(observed[0]!.reason).toBe(reason)
		await expect(
			report.perm.can(ReportFixture.perms.actions['report.read'], incoming),
		).rejects.toBe(reason)
		expect(await report.perm.can(ReportFixture.perms.actions['report.read'], peer)).toBe(true)
	})
})

it('shares a generation view with its Part and in a caller view, while forks share one action definition', async () => {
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
	const action = ReportFixture.perms.actions['report.export']
	const context = event.with(eastReport.project, 'A')
	expect(eastReport.part.perm).not.toBe(eastReport.perm)
	expect(westReport.project).toBe(eastReport.project)
	await expect(eastReport.part.perm.can(action, context)).resolves.toBe(true)
	await expect(caller.reports.invoke(action, context)).resolves.toEqual({
		caller: caller.ctx,
		allowed: true,
	})
	await expect(westReport.perm.can({ ...action } as Perm.Action, context)).rejects.toThrow(
		TypeError,
	)
	const eastView = await eastReport.perm.access(context)
	const westView = await westReport.perm.access(context)

	host.stop(east)
	await host.commit()
	expect(eastView.isFresh).toBe(false)
	expect(() => eastView.can(action)).toThrow(expect.objectContaining({ reason: 'stale_view' }))
	expect(westView.isFresh).toBe(true)
	await expect(eastReport.perm.can(action, context)).resolves.toBe(false)
	await expect(westReport.perm.can(action, context)).resolves.toBe(true)
	const reason = new Error('cancelled after owner shutdown')
	await expect(
		eastReport.perm.can(action, context.withSignal(AbortSignal.abort(reason))),
	).rejects.toBe(reason)

	host.start(east)
	await host.commit()
	const restarted = host.require(east)
	expect(restarted.project).toBe(eastReport.project)
	await expect(restarted.perm.can(action, context)).resolves.toBe(true)
})

const contestedName = 'permission.fixture.contested'
const configuredRootScope = defineRootPermissionScope({
	key: 'permission.fixture.global',
	type: String,
})
const reportRead = {
	description: 'Read reports',
	defaultEffect: 'allow',
} as const
const contestedActions = {
	'report.read': reportRead,
	'report.export': { description: 'Export reports', defaultEffect: 'deny' },
} as const
let initFailureContext: Perm.Context | undefined
let hookFailureContext: Perm.Context | undefined

class IncrementalRegistrationPart extends PluginPart<IncrementalRegistration> {
	protected override init() {
		this.ctx.service(Perm).register(IncrementalRegistration.partExtra)
	}
}

const IncrementalRegistrationRef = definePluginRef<IncrementalRegistration>()

@Plugin()
class IncrementalRegistration extends BasePlugin {
	static readonly base = definePluginPermissions(IncrementalRegistrationRef, {
		scopes: { project: { type: String } },
		actions: { 'report.read': reportRead },
	})
	static readonly partExtra = definePluginPermissions(IncrementalRegistrationRef, {
		scopes: { tenant: { type: String } },
		actions: { 'report.export': contestedActions['report.export'] },
	})
	static readonly duplicateAction = definePluginPermissions(IncrementalRegistrationRef, {
		scopes: { region: { type: String } },
		actions: { 'report.export': contestedActions['report.export'] },
	})
	static readonly duplicateScope = definePluginPermissions(IncrementalRegistrationRef, {
		scopes: { tenant: { type: String } },
		actions: { 'report.delete': { description: 'Delete', defaultEffect: 'deny' } },
	})
	readonly part = this.$use.part(IncrementalRegistrationPart)
	constructorError?: unknown
	duplicateActionError?: unknown
	duplicateScopeError?: unknown

	constructor() {
		super()
		try {
			this.ctx.service(Perm).register(IncrementalRegistration.base)
		} catch (cause) {
			this.constructorError = cause
		}
	}

	protected override init() {
		const perm = this.ctx.service(Perm)
		perm.register(IncrementalRegistration.base)
		try {
			perm.register(IncrementalRegistration.duplicateAction)
		} catch (cause) {
			this.duplicateActionError = cause
		}
		try {
			perm.register(IncrementalRegistration.duplicateScope)
		} catch (cause) {
			this.duplicateScopeError = cause
		}
	}

	registerAfterInit() {
		this.ctx.service(Perm).register(IncrementalRegistration.duplicateAction)
	}
}

@Plugin()
class LateEngineProvider extends BasePlugin {
	constructorError?: unknown

	constructor() {
		super()
		try {
			this.ctx.service(PermissionEngine).provide({
				can: async () => true,
				access: async () => ({
					policyRevision: 1,
					expiresAt: null,
					isFresh: true,
					can: () => true,
				}),
			})
		} catch (cause) {
			this.constructorError = cause
		}
	}

	provideAfterInit() {
		this.ctx.service(PermissionEngine).provide({
			can: async () => true,
			access: async () => ({ policyRevision: 1, expiresAt: null, isFresh: true, can: () => true }),
		})
	}
}

it('merges disjoint registrations across Plugin and Part init(), rejects duplicates, and enforces the init() window', async () => {
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host
		.add([EngineFixture, IncrementalRegistration, LateEngineProvider])
		.start(EngineFixture)
		.start(IncrementalRegistration)
		.start(LateEngineProvider)
	await host.commit()

	const plugin = host.require(IncrementalRegistration)
	const lateEngine = host.require(LateEngineProvider)
	expect(plugin.constructorError).toBeInstanceOf(Error)
	expect((plugin.constructorError as Error).message).toMatch(/init\(\)/i)
	expect(lateEngine.constructorError).toBeInstanceOf(Error)
	expect((lateEngine.constructorError as Error).message).toMatch(/init\(\)/i)
	expect(() => plugin.registerAfterInit()).toThrow(/init\(\)/i)
	expect(() => lateEngine.provideAfterInit()).toThrow(/init\(\)/i)

	expect(plugin.duplicateActionError).toBeInstanceOf(TypeError)
	expect((plugin.duplicateActionError as Error).message).toMatch(/duplicate|already/i)
	expect(plugin.duplicateScopeError).toBeInstanceOf(TypeError)
	expect((plugin.duplicateScopeError as Error).message).toMatch(/duplicate|already/i)

	const catalog = host.require(EngineFixture).slot.catalog
	expect([...catalog.actions(IncrementalRegistration)].map(({ action }) => action).sort()).toEqual([
		'report.export',
		'report.read',
	])
	expect(
		catalog.scopes
			.list()
			.map(({ key }) => key)
			.sort(),
	).toEqual(['project', 'tenant'])
})

const InvalidPermissionTextRef = definePluginRef<InvalidPermissionText>()

@Plugin()
class InvalidPermissionText extends BasePlugin {
	readonly failures: unknown[] = []

	protected override init() {
		const perm = this.ctx.service(Perm)
		const scope = { type: Number }
		const action = contestedActions['report.export']
		const invalid = () => ''
		for (const field of ['label', 'description'] as const) {
			for (const spec of [
				{
					scopes: { project: { ...scope, [field]: invalid } },
					actions: { 'report.export': action },
				},
				{
					scopes: { project: scope },
					actions: { 'report.export': { ...action, [field]: invalid } },
				},
			]) {
				try {
					perm.register(definePluginPermissions(InvalidPermissionTextRef, spec))
				} catch (cause) {
					this.failures.push(cause)
				}
			}
		}
		perm.register(
			definePluginPermissions(InvalidPermissionTextRef, {
				scopes: { project: { ...scope, type: String } },
				actions: { 'report.read': reportRead },
			}),
		)
	}
}

it('rejects invalid default scope and action text without publishing any part of those batches', async () => {
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host.add([EngineFixture, InvalidPermissionText]).start(EngineFixture).start(InvalidPermissionText)
	await host.commit()

	const { failures } = host.require(InvalidPermissionText)
	expect(failures).toEqual([
		expect.objectContaining({ message: expect.stringMatching(/label/i) }),
		expect.objectContaining({ message: expect.stringMatching(/label/i) }),
		expect.objectContaining({ message: expect.stringMatching(/description/i) }),
		expect.objectContaining({ message: expect.stringMatching(/description/i) }),
	])
	const catalog = host.require(EngineFixture).slot.catalog
	expect([...catalog.actions(InvalidPermissionText)].map(({ action }) => action)).toEqual([
		'report.read',
	])
	expect(catalog.scopes.list()).toMatchObject([{ key: 'project', codec: 'stringId' }])
})

const ProjectDisplayRef = definePluginRef<ProjectDisplay>()

function defineDisplayedProject(label: (locale?: string) => string) {
	return definePluginPermissions(ProjectDisplayRef, {
		scopes: { project: { type: String, label } },
	})
}

@Plugin()
class ProjectDisplay extends BasePlugin {
	static readonly perms = defineDisplayedProject((locale) =>
		locale === 'zh-CN' ? '项目' : 'Project',
	)
	readonly project = ProjectDisplay.perms.scopes.project

	protected override init() {
		this.ctx.service(Perm).register(ProjectDisplay.perms)
	}
}

it('replaces a committed scope label while retaining its scopeId, ordinal, and existing selectors', async () => {
	class UpdatedProjectDisplay extends BasePlugin {
		static readonly perms = defineDisplayedProject((locale) =>
			locale === 'zh-CN' ? '报表项目' : 'Report project',
		)
		readonly project = UpdatedProjectDisplay.perms.scopes.project

		protected override init() {
			this.ctx.service(Perm).register(UpdatedProjectDisplay.perms)
		}
	}
	lowerTestReplacement(ProjectDisplay, UpdatedProjectDisplay)
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host.add([EngineFixture, ProjectDisplay]).start(EngineFixture).start(ProjectDisplay)
	await host.commit()
	const original = host.require(ProjectDisplay).project
	const { slot } = host.require(EngineFixture)
	const previous = slot.catalog
	const previousScope = previous.scopes.scope(original.scopeId)!
	const selector = previous.scopes.serialize(original.eq('west'))

	host.replace(ProjectDisplay, UpdatedProjectDisplay)
	await host.commit()
	const next = slot.catalog
	const nextScope = next.scopes.scope(original.scopeId)!
	expect(host.require(ProjectDisplay).project.scopeId).toBe(original.scopeId)
	expect(next.catalogRevision).toBe(previous.catalogRevision + 1)
	expect(nextScope.ordinal).toBe(previousScope.ordinal)
	expect(nextScope.codec).toBe(previousScope.codec)
	expect((previousScope.label as (locale: string) => string)('en')).toBe('Project')
	expect((nextScope.label as (locale: string) => string)('en')).toBe('Report project')
	expect((nextScope.label as (locale: string) => string)('zh-CN')).toBe('报表项目')
	expect(next.scopes.serialize(next.scopes.selectorFromDto(selector))).toEqual(selector)
})

const ContestedClaimRef = definePluginRef<ContestedClaim>()

@Plugin()
class ContestedClaim extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
	static readonly text = definePluginPermissions(ContestedClaimRef, {
		scopes: { [contestedName]: { type: String } },
		actions: contestedActions,
	})
	static readonly integer = definePluginPermissions(ContestedClaimRef, {
		scopes: { [contestedName]: { type: Number } },
		actions: contestedActions,
	})
	static readonly relabeled = definePluginPermissions(ContestedClaimRef, {
		scopes: { [contestedName]: { type: String, label: 'Different Label' } },
		actions: contestedActions,
	})

	protected override init() {
		const node = this.ctx.pluginInfo.nodeAddress
		const fork = node.variant === 'fork' ? node.forkId : undefined
		const perm = this.ctx.service(Perm)
		if (fork === 'integer') perm.register(ContestedClaim.integer)
		else if (fork === 'label') perm.register(ContestedClaim.relabeled)
		else perm.register(ContestedClaim.text)
	}
}

const ForkPolicyRef = definePluginRef<ForkPolicy>()

@Plugin()
class ForkPolicy extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
	protected override init() {
		const node = this.ctx.pluginInfo.nodeAddress
		this.ctx.service(Perm).register(
			definePluginPermissions(ForkPolicyRef, {
				actions: {
					'fork.read': {
						description: 'Read',
						defaultEffect:
							node.variant === 'fork' && node.forkId === 'restricted' ? 'deny' : 'allow',
					},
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
	const original = before.action(ForkPolicy, 'fork.read')
	const report = before.action(ReportFixture, 'report.read')
	expect(original?.defaultEffect).toBe('allow')
	expect(report).toBeDefined()
	expect('ordinal' in ReportFixture.perms.actions['report.read']).toBe(false)
	expect(Number.isInteger(original?.ordinal)).toBe(true)
	expect(Number.isInteger(report?.ordinal)).toBe(true)
	expect(original!.ordinal).toBeGreaterThanOrEqual(0)
	expect(report!.ordinal).toBeGreaterThanOrEqual(0)
	expect(original!.ordinal).not.toBe(report!.ordinal)

	host.start(restricted)
	const failed = await host.commitAllowFail()
	assertPluginLifecycleIssue(failed, restricted, {
		kind: 'start_failed',
		message: /conflicting declarations/i,
	})
	expect(slot.catalog).toBe(before)

	host.stop(primary).start(restricted)
	await host.commit()
	const replaced = slot.catalog.action(ForkPolicy, 'fork.read')
	expect(replaced?.defaultEffect).toBe('deny')
	expect(replaced?.ordinal).toBe(original!.ordinal)
	expect(replaced).not.toBe(original)
	expect(slot.catalog.action(ReportFixtureRef, 'report.read')).toBe(report)
	expect(before.action(ForkPolicyRef, 'fork.read')).toBe(original)

	host.stop(restricted)
	await host.commit()
	expect(slot.catalog.action(ForkPolicy.definitionAddress(), 'fork.read')).toBeUndefined()

	host.start(primary)
	await host.commit()
	expect(slot.catalog.action(ForkPolicy, 'fork.read')?.ordinal).toBe(original!.ordinal)
})

const InitRejectedRef = definePluginRef<InitRejected>()

@Plugin()
class InitRejected extends BasePlugin {
	static readonly perms = definePluginPermissions(InitRejectedRef, {
		scopes: { 'permission.fixture.init-rejected': { type: String } },
		actions: {
			'report.read': { description: 'Read reports', defaultEffect: 'allow' },
		},
	})
	protected override init() {
		const perm = this.ctx.service(Perm)
		perm.register(InitRejected.perms)
		initFailureContext = event.with(
			InitRejected.perms.scopes['permission.fixture.init-rejected'],
			'rejected',
		)
		throw new Error('fixture init rejected')
	}
}

const HookRejectedRef = definePluginRef<HookRejected>()

@Plugin()
class HookRejected extends BasePlugin {
	static readonly perms = definePluginPermissions(HookRejectedRef, {
		scopes: { 'permission.fixture.hook-rejected': { type: String } },
		actions: {
			'report.read': { description: 'Read reports', defaultEffect: 'allow' },
		},
	})
	protected override init() {
		const perm = this.ctx.service(Perm)
		perm.register(HookRejected.perms)
		hookFailureContext = event.with(
			HookRejected.perms.scopes['permission.fixture.hook-rejected'],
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
				pluginDefinitionAddressEqual(
					pluginInfo.definitionAddress,
					HookRejected.definitionAddress(),
				),
			)
			return ctx ? [{ ctx, error: new Error('fixture host hook rejected') }] : undefined
		},
	}),
})

it('publishes root scopes from assembly and commits only surviving plugin actions and scopes', async () => {
	let duringPrepare: PermissionEngine.Catalog | undefined
	let engine: EngineFixture | undefined
	const hook = defineHostService({
		name: 'Permission test lifecycle',
		provides: [],
		lifecycle: () => ({
			prepareCommit({ started }) {
				if (
					!started.some(({ pluginInfo }) =>
						pluginDefinitionAddressEqual(
							pluginInfo.definitionAddress,
							ContestedClaim.definitionAddress(),
						),
					)
				)
					return
				duringPrepare = engine!.slot.catalog
			},
		}),
	})
	await using host = await createServiceInternalTestHarness({
		services: [permissions({ scopes: [configuredRootScope] }), vetoHook, hook],
	})
	host.add(EngineFixture).start(EngineFixture)
	await host.commit()
	engine = host.require(EngineFixture)
	const before = engine.slot.catalog
	const rootScope = before.scopes.scope(configuredRootScope.scopeId)!
	expect(rootScope.codec.name).toBe('stringId')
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
		kind: 'start_failed',
		message: /conflicting types/i,
	})
	assertPluginLifecycleIssue(summary, labelFork, {
		kind: 'start_failed',
		message: /conflicting (?:types|declarations)/i,
	})
	assertPluginLifecycleIssue(summary, HookRejected, {
		kind: 'start_failed',
		message: 'fixture host hook rejected',
	})
	assertPluginLifecycleIssue(summary, InitRejected, {
		kind: 'start_failed',
		message: 'fixture init rejected',
	})
	expect(host.isRunning(first)).toBe(true)
	expect(duringPrepare).toBe(before)
	expect(duringPrepare?.scopes.list().map(({ scopeId }) => scopeId)).toEqual([
		configuredRootScope.scopeId,
	])
	const committed = engine.slot.catalog
	expect(committed.catalogRevision).toBe(before.catalogRevision + 1)
	const contestedId = formatPermissionScopeId({
		definition: ContestedClaim.definitionAddress(),
		key: contestedName,
	})
	expect(
		committed.scopes
			.list()
			.map(({ scopeId }) => scopeId)
			.sort(),
	).toEqual([contestedId, configuredRootScope.scopeId].sort())
	const committedActions = [...committed.actions()]
	expect(
		committedActions.map(({ definition }) => formatPluginDefinitionReference(definition)),
	).toEqual([
		formatPluginDefinitionReference(ContestedClaim.definitionAddress()),
		formatPluginDefinitionReference(ContestedClaim.definitionAddress()),
	])
	expect(committedActions.map(({ ordinal }) => ordinal).sort((a, b) => a - b)).toEqual([0, 1])
	expect(committed.scopes.scope(configuredRootScope.scopeId)?.ordinal).toBe(rootScope.ordinal)
	expect(initFailureContext!.toScopes()).toEqual([
		{
			definition: InitRejected.definitionAddress(),
			key: 'permission.fixture.init-rejected',
			value: 'rejected',
		},
	])
	expect(committed.scopes.contextValues(initFailureContext!).size).toBe(0)
	expect(hookFailureContext!.toScopes()).toEqual([
		{
			definition: HookRejected.definitionAddress(),
			key: 'permission.fixture.hook-rejected',
			value: 'rejected',
		},
	])
	expect(committed.scopes.contextValues(hookFailureContext!).size).toBe(0)
})

const observedOptionalProvider: boolean[] = []

const OptionalClaimRef = definePluginRef<OptionalClaim>()

@Plugin()
class OptionalClaim extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
	static readonly text = definePluginPermissions(OptionalClaimRef, {
		scopes: { [contestedName]: { type: String } },
		actions: { 'report.read': reportRead },
	})
	static readonly integer = definePluginPermissions(OptionalClaimRef, {
		scopes: { [contestedName]: { type: Number } },
		actions: { 'report.read': reportRead },
	})
	protected override init(init: PluginInit) {
		const node = this.ctx.pluginInfo.nodeAddress
		const perm = this.ctx.service(Perm)
		if (node.variant === 'fork' && node.forkId === 'anchor') {
			perm.register(OptionalClaim.text)
			return
		}
		const provider = init.optional(HookRejectedRef)
		observedOptionalProvider.push(provider !== undefined)
		if (provider) perm.register(OptionalClaim.text)
		else perm.register(OptionalClaim.integer)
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
		kind: 'start_failed',
		message: /conflicting types/i,
	})
	expect(host.isRunning(anchor)).toBe(true)
	const catalog = host.require(EngineFixture).slot.catalog
	expect(catalog.catalogRevision).toBe(1)
	expect(catalog.scopes.list()).toEqual([
		{
			scopeId: OptionalClaim.text.scopes[contestedName].scopeId,
			definition: OptionalClaim.definitionAddress(),
			key: contestedName,
			codec: 'stringId',
		},
	])
	expect([...catalog.actions(OptionalClaim)]).toHaveLength(1)
})

let pendingClaim: Perm.Context | undefined
let pendingClaimRelease: Promise<void>

const PendingClaimRef = definePluginRef<PendingClaim>()

@Plugin()
class PendingClaim extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
	static readonly number = definePluginPermissions(PendingClaimRef, {
		scopes: { 'permission.fixture.pending': { type: Number } },
		actions: { 'report.read': reportRead },
	})
	static readonly text = definePluginPermissions(PendingClaimRef, {
		scopes: { 'permission.fixture.pending': { type: String } },
		actions: { 'report.read': reportRead },
	})
	protected override async init() {
		const perm = this.ctx.service(Perm)
		const node = this.ctx.pluginInfo.nodeAddress
		if (node.variant === 'fork' && node.forkId === 'a-fork') {
			perm.register(PendingClaim.text)
			return
		}
		perm.register(PendingClaim.number)
		const context = event.with(PendingClaim.number.scopes['permission.fixture.pending'], 1)
		await expect(
			perm.can(PendingClaim.number.actions['report.read'], context),
		).rejects.toMatchObject({
			reason: 'not_ready',
		})
		pendingClaim = context
		await pendingClaimRelease
	}
}

it('uses the committed catalog for a context built during another generation’s init', async () => {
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
		await expect(
			reports.perm.can(ReportFixture.perms.actions['report.read'], pendingClaim!),
		).resolves.toBe(true)
	} finally {
		ready.resolve()
	}
	const result = await commit
	assertPluginLifecycleIssue(result, loser, {
		kind: 'start_failed',
		message: /conflicting types/i,
	})
	await expect(
		reports.perm.can(ReportFixture.perms.actions['report.read'], pendingClaim!),
	).rejects.toThrow(/Conflicting codec/)
})

describe('resident cached provider evaluation (shared harness)', () => {
	let host: ServiceInternalTestHarness
	let perm: Perm

	beforeAll(async () => {
		host = await createServiceInternalTestHarness({ services: [permissions()] })
		host.add([ReportFixture, SharedCachedEngine]).start(ReportFixture).start(SharedCachedEngine)
		await host.commit()
		perm = host.require(ReportFixture).perm
	})

	afterAll(async () => {
		await host?.dispose()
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
		sharedCachedPlan = { allowed: true, cached: { can: decide, access }, read, view }

		expect(await perm.can(ReportFixture.perms.actions['report.read'], context)).toBe(false)
		expect(decide.mock.calls[0]![1]).toBe(context)
		decide.mockReturnValue(true)
		expect(await perm.can(ReportFixture.perms.actions['report.read'], context)).toBe(true)
		const bound = await perm.access(context)
		expect(access.mock.calls[0]![0]).toBe(context)
		expect(bound.can(ReportFixture.perms.actions['report.read'])).toBe(false)

		const duringRead = new AbortController()
		const inFlightReason = new Error('cancelled during synchronous read')
		decide.mockImplementationOnce(() => {
			duringRead.abort(inFlightReason)
			return true
		})
		await expect(
			perm.can(ReportFixture.perms.actions['report.read'], event.withSignal(duringRead.signal)),
		).rejects.toBe(inFlightReason)

		const reason = new Error('cancelled before check')
		controller.abort(reason)
		expect(bound.isFresh).toBe(false)
		expect(() => bound.can(ReportFixture.perms.actions['report.read'])).toThrow(reason)
		await expect(perm.can(ReportFixture.perms.actions['report.read'], context)).rejects.toBe(reason)
		await expect(perm.access(context)).rejects.toBe(reason)
		expect(read).not.toHaveBeenCalled()
		expect(view).not.toHaveBeenCalled()
	})

	it('denies offline addresses without binding a view and preserves NaN cancellation on cold reads', async () => {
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
		sharedCachedPlan = {
			allowed: true,
			cached: { can: () => undefined, access: cachedAccess },
			read: coldRead,
			view: coldAccess,
		}

		expect(
			await sharedCachedDecisions.can(
				{ definition: ReportFixture.definitionAddress(), action: 'report.offline' },
				event,
			),
		).toBe(false)
		expect(cachedAccess).not.toHaveBeenCalled()
		expect(coldAccess).not.toHaveBeenCalled()

		const mutable = {
			definition: { ...ReportFixture.definitionAddress() },
			action: 'report.read',
		}
		const pendingMutable = sharedCachedDecisions.can(mutable, event)
		mutable.action = 'report.offline'
		expect(await pendingMutable).toBe(true)

		const nanController = new AbortController()
		const pendingNan = perm.can(
			ReportFixture.perms.actions['report.read'],
			event.withSignal(nanController.signal),
		)
		nanController.abort(Number.NaN)
		const caughtNan = await pendingNan.then(
			(): unknown => undefined,
			(error: unknown) => error,
		)
		expect(Object.is(caughtNan, Number.NaN)).toBe(true)
	})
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
	const { perm } = host.require(ReportFixture)
	expect(await perm.can(ReportFixture.perms.actions['report.read'], context)).toBe(true)
	const fallback = await perm.access(context)
	expect(fallback.can(ReportFixture.perms.actions['report.read'])).toBe(true)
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
	await expect(perm.can(ReportFixture.perms.actions['report.read'], context)).rejects.toThrow(
		TypeError,
	)
	await expect(perm.access(context)).rejects.toThrow(TypeError)
	expect(read).toHaveBeenCalledTimes(1)
	decide.mockReturnValue(undefined)
	const other = new AbortController()
	await perm.can(ReportFixture.perms.actions['report.read'], event.withSignal(other.signal))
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

it('retries a decision across a catalog commit and rebinds a stale resident policy view', async () => {
	const entered = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const read = vi
		.fn(async () => false)
		.mockImplementationOnce(async () => {
			entered.resolve()
			await release.promise
			return true
		})
	const current: PermissionEngine.View = {
		policyRevision: 2,
		expiresAt: null,
		isFresh: true,
		can: () => false,
	}
	const stale: PermissionEngine.View = { ...current, policyRevision: 1, isFresh: false }
	const access = vi.fn(() => current).mockReturnValueOnce(stale)
	enginePlan = { allowed: true, cached: { access }, read }
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host.add([ReportFixture, EngineFixture]).start(ReportFixture).start(EngineFixture)
	await host.commit()
	const { perm } = host.require(ReportFixture)

	const decision = perm.can(ReportFixture.perms.actions['report.read'], event)
	try {
		await entered.promise
		host.add(AuditFixture).start(AuditFixture)
		await host.commit()
	} finally {
		release.resolve()
	}
	await expect(decision).resolves.toBe(false)
	expect(read).toHaveBeenCalledTimes(2)

	const rebound = await perm.access(event)
	expect(rebound.policyRevision).toBe(2)
	expect(access).toHaveBeenCalledTimes(2)
	access.mockReturnValue(stale)
	await expect(perm.access(event)).rejects.toMatchObject({ reason: 'policy_busy' })
})

it('admits the engine after commit, releases failed reservations, and drains the old instance before replacement', async () => {
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host.add(ReportFixture).start(ReportFixture)
	await host.commit()
	const reports = host.require(ReportFixture)
	const handle = ReportFixture.perms.actions['report.export']
	const context = event.with(reports.project, 'A')
	await expect(reports.perm.can(handle, context)).rejects.toMatchObject({ reason: 'not_ready' })
	enginePlan = {
		allowed: true,
		provide() {
			throw new Error('engine open failed')
		},
	}
	host.add(EngineFixture).start(EngineFixture)
	const failed = await host.commitAllowFail()
	assertPluginLifecycleIssue(failed, EngineFixture, {
		kind: 'start_failed',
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
		await expect(decisions.access(context)).rejects.toMatchObject({ reason: 'not_ready' })
		await expect(decisions.can(address, context)).rejects.toMatchObject({ reason: 'not_ready' })
		await expect(reports.perm.can(handle, context)).rejects.toMatchObject({ reason: 'not_ready' })
	} finally {
		ready.resolve()
		await start
	}
	host.add(DuplicateEngine).start(DuplicateEngine)
	const duplicate = await host.commitAllowFail()
	assertPluginLifecycleIssue(duplicate, DuplicateEngine, {
		kind: 'start_failed',
		message: /already reserved/i,
	})
	expect(duplicateActivated).toBe(false)
	await expect(reports.perm.can(handle, context)).resolves.toBe(true)
	const byAddress = await decisions.access(context)
	expect(byAddress.can(address)).toBe(true)
	const view = await reports.perm.access(context)
	expect(view.can(handle)).toBe(true)
	const pending = reports.perm.can(handle, createPermContext('job:hold')).then(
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
		await expect(reports.perm.can(handle, context)).rejects.toMatchObject({ reason: 'not_ready' })
	} finally {
		release.resolve()
		await restart
	}
	expect(lifecycle).toEqual(['old read settled', 'old engine stopped', 'new engine provided'])
	await expect(pending).resolves.toMatchObject({ error: { reason: 'not_ready' } })
	const newView = await reports.perm.access(context)
	expect(newView.policyRevision).toBe(view.policyRevision)
	expect(newView.catalogRevision).toBe(view.catalogRevision)
	expect(newView.can(handle)).toBe(false)
	await expect(decisions.can(address, context)).rejects.toMatchObject({ reason: 'not_ready' })
	await expect(decisions.access(context)).rejects.toMatchObject({ reason: 'not_ready' })
	expect(() => byAddress.can(address)).toThrow(expect.objectContaining({ reason: 'stale_view' }))
	expect(() => view.can(handle)).toThrow(expect.objectContaining({ reason: 'stale_view' }))
	await expect(reports.perm.can(handle, context)).resolves.toBe(false)
})

const globalTenantScope = defineRootPermissionScope({ key: 'tenant', type: String })
const globalChannelScope = defineRootPermissionScope({ key: 'channel', type: Number })

const DiscordProviderRef = definePluginRef<DiscordProvider>()

@Plugin()
class DiscordProvider extends BasePlugin {
	static readonly perms = definePluginPermissions(DiscordProviderRef, {
		scopes: {
			channel: { type: BigInt, description: 'Discord channel' },
			guild: { type: BigInt },
		},
		actions: {
			'message.send': {
				description: 'Send Discord message',
				defaultEffect: 'allow',
				scopes: ['channel', 'guild', globalTenantScope],
			},
			'mod.ban': {
				description: 'Ban Discord member',
				defaultEffect: 'deny',
				scopes: ['guild'],
			},
		},
	})
	readonly perm = this.ctx.service(Perm)
	protected override init() {
		this.perm.register(DiscordProvider.perms)
	}
}

const SlackProviderRef = definePluginRef<SlackProvider>()

@Plugin()
class SlackProvider extends BasePlugin {
	static readonly perms = definePluginPermissions(SlackProviderRef, {
		scopes: {
			channel: { type: String, description: 'Slack channel' },
		},
		actions: {
			'message.post': {
				description: 'Post Slack message',
				defaultEffect: 'deny',
				scopes: ['channel', DiscordProvider.perms.scopes.guild],
			},
		},
	})
	readonly perm = this.ctx.service(Perm)
	protected override init() {
		this.perm.register(SlackProvider.perms)
	}
}

class RelayDenied extends TaggedError('relay_denied')<{ readonly message: string }> {
	override readonly name = 'RelayDenied'
	readonly code = 'relay_denied'
}

const CrossPluginConsumerRef = definePluginRef<CrossPluginConsumer>()

@Plugin()
class CrossPluginConsumer extends BasePlugin {
	static readonly perms = definePluginPermissions(CrossPluginConsumerRef, {
		actions: {
			'bridge.relay': {
				description: 'Relay messages',
				defaultEffect: 'allow',
			},
		},
	})
	readonly perm = this.ctx.service(Perm)
	protected override init() {
		this.perm.register(CrossPluginConsumer.perms)
	}
	async relay(channelId: bigint, caller: Perm.Context) {
		const scoped = caller.with(DiscordProvider.perms.scopes.channel, channelId)
		const allowed = await this.perm.can(CrossPluginConsumer.perms.actions['bridge.relay'], scoped)
		if (!allowed) return Result.err(new RelayDenied({ message: 'Permission denied' }))
		return Result.ok(channelId)
	}
}

it('isolates identical local scope keys across plugins and host root with distinct scopeIds and ordinals', async () => {
	await using host = await createServiceInternalTestHarness({
		services: [permissions({ scopes: [globalChannelScope, globalTenantScope] })],
	})
	host.add([EngineFixture, DiscordProvider, SlackProvider])
	host.start(EngineFixture).start(DiscordProvider).start(SlackProvider)
	await host.commit()

	const catalog = host.require(EngineFixture).slot.catalog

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
	const sendAction = catalog.action(DiscordProvider, 'message.send')
	expect(sendAction?.scopes).toEqual([
		DiscordProvider.perms.scopes.channel.scopeId,
		DiscordProvider.perms.scopes.guild.scopeId,
		'tenant',
	])
	const postAction = catalog.action(SlackProvider, 'message.post')
	expect(postAction?.scopes).toEqual([
		SlackProvider.perms.scopes.channel.scopeId,
		DiscordProvider.perms.scopes.guild.scopeId,
	])

	// All three 'channel' scopes coexist independently in one context and one selector.
	const ctx = createPermContext('user:alice', {
		scopes: [
			DiscordProvider.perms.scopes.channel.of(1001n),
			SlackProvider.perms.scopes.channel.of('C-general'),
			globalChannelScope.of(42),
		],
	})
	expect(ctx.get(DiscordProvider.perms.scopes.channel)).toBe(1001n)
	expect(ctx.get(SlackProvider.perms.scopes.channel)).toBe('C-general')
	expect(ctx.get(globalChannelScope)).toBe(42)

	const values = catalog.scopes.contextValues(ctx)
	expect(values.get(discordChannelEntry!.ordinal)).toBe(1001n)
	expect(values.get(slackChannelEntry!.ordinal)).toBe('C-general')
	expect(values.get(rootChannelEntry!.ordinal)).toBe(42)

	const selector = allOfScopes(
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
			perm.register(globalTenantScope as never)
		} catch (error) {
			ownershipProbeErrors.pluginRegisterRootScope = error
		}
		try {
			perm.register(DiscordProvider.perms)
		} catch (error) {
			ownershipProbeErrors.pluginRegisterForeignDecl = error
		}
	}
}

it('enforces permission declaration ownership', async () => {
	ownershipProbeErrors = {}

	await expect(async () => {
		await using _host = await createServiceInternalTestHarness({
			services: [permissions({ scopes: [DiscordProvider.perms.scopes.channel as never] })],
		})
	}).rejects.toThrow(TypeError)
	await using host = await createServiceInternalTestHarness({
		services: [permissions({ mode: 'allow-all' })],
	})
	// @ts-expect-error Perm is owner-only and unavailable on RootContext.
	expect(() => host.ctx.service(Perm)).toThrow(
		expect.objectContaining({ code: 'context_service_access_denied' }),
	)

	host.add([DiscordProvider, OwnershipProbe]).start(DiscordProvider).start(OwnershipProbe)
	await host.commit()

	expect(ownershipProbeErrors.pluginRegisterRootScope).toBeInstanceOf(TypeError)
	expect(ownershipProbeErrors.pluginRegisterForeignDecl).toBeInstanceOf(TypeError)
})

it('resolves cross-plugin static actions against the current provider catalog', async () => {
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
	const consumer = host.require(CrossPluginConsumer)

	// Consumer builds context using static Perm.Scope without registering any scope itself.
	const okCtx = createPermContext('user:alice', {
		scopes: [
			DiscordProvider.perms.scopes.channel.of(1001n),
			// Slack is NOT started: its static scope is silently omitted (fail-closed) without crashing.
			SlackProvider.perms.scopes.channel.of('C-offline'),
		],
	})
	const wrongChannelCtx = createPermContext('user:alice', {
		scopes: [DiscordProvider.perms.scopes.channel.of(2002n)],
	})
	const adminCtx = createPermContext('user:admin', {
		scopes: [DiscordProvider.perms.scopes.channel.of(1001n)],
	})

	// Unregistered scope selector cannot be serialized against committed catalog.
	expect(() =>
		activeCatalog.scopes.serialize(SlackProvider.perms.scopes.channel.eq('C-offline')),
	).toThrow(/Unknown permission scope/)

	// Cross-plugin checks resolve committed actions.
	await expect(
		consumer.perm.can(DiscordProvider.perms.actions['message.send'], okCtx),
	).resolves.toBe(true)
	await expect(
		consumer.perm.can(DiscordProvider.perms.actions['message.send'], wrongChannelCtx),
	).resolves.toBe(false)
	await expect(consumer.perm.can(DiscordProvider.perms.actions['mod.ban'], okCtx)).resolves.toBe(
		false,
	)
	await expect(consumer.perm.can(DiscordProvider.perms.actions['mod.ban'], adminCtx)).resolves.toBe(
		true,
	)
	// Offline provider (Slack not started) -> fail-closed false, never throws!
	await expect(consumer.perm.can(SlackProvider.perms.actions['message.post'], okCtx)).resolves.toBe(
		false,
	)

	// Cross-plugin Perm.access batch checks.
	const view = await consumer.perm.access(okCtx)
	expect(view.can(DiscordProvider.perms.actions['message.send'])).toBe(true)
	expect(view.can(DiscordProvider.perms.actions['mod.ban'])).toBe(false)
	expect(view.can(SlackProvider.perms.actions['message.post'])).toBe(false)
	expect(
		view.checkMany([
			CrossPluginConsumer.perms.actions['bridge.relay'],
			DiscordProvider.perms.actions['message.send'],
			DiscordProvider.perms.actions['mod.ban'],
			SlackProvider.perms.actions['message.post'],
		]),
	).toEqual([true, true, false, false])
	expect(
		view.filterAllowed(['message.send', 'mod.ban', 'message.post'] as const, (item) =>
			item === 'message.post'
				? SlackProvider.perms.actions['message.post']
				: DiscordProvider.perms.actions[item],
		),
	).toEqual(['message.send'])

	expect(await consumer.relay(1001n, createPermContext('user:alice'))).toEqual(Result.ok(1001n))
	expect(await consumer.relay(2002n, createPermContext('user:alice'))).toMatchObject({
		status: 'error',
		error: { _tag: 'relay_denied', code: 'relay_denied' },
	})

	// Stop DiscordProvider: cross-plugin checks fail closed (false), never throw!
	host.stop(DiscordProvider)
	await host.commit()
	activeCatalog = engine.slot.catalog
	await expect(
		consumer.perm.can(DiscordProvider.perms.actions['message.send'], okCtx),
	).resolves.toBe(false)
	const offlineView = await consumer.perm.access(okCtx)
	expect(offlineView.can(DiscordProvider.perms.actions['message.send'])).toBe(false)

	host.start(DiscordProvider)
	await host.commit()
	activeCatalog = engine.slot.catalog
	await expect(
		consumer.perm.can(DiscordProvider.perms.actions['message.send'], okCtx),
	).resolves.toBe(true)
})

it('discards a pending decision after its target leaves the committed catalog', async () => {
	const started = Promise.withResolvers<void>()
	const decision = Promise.withResolvers<boolean>()
	enginePlan = {
		allowed: true,
		read: () => {
			started.resolve()
			return decision.promise
		},
	}
	await using host = await createServiceInternalTestHarness({ services: [permissions()] })
	host.add([EngineFixture, ReportFixture, CrossPluginConsumer])
	host.start(EngineFixture).start(ReportFixture).start(CrossPluginConsumer)
	await host.commit()
	const consumer = host.require(CrossPluginConsumer)
	const action = ReportFixture.perms.actions['report.read']
	const pending = consumer.perm.can(action, event)
	try {
		await started.promise
		host.stop(ReportFixture)
		await host.commit()
	} finally {
		decision.resolve(true)
	}
	await expect(pending).resolves.toBe(false)
	host.start(ReportFixture)
	await host.commit()
	await expect(consumer.perm.can(action, event)).resolves.toBe(true)
})
