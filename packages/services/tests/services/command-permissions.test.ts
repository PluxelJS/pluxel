import { BasePlugin, Plugin } from '@pluxel/core/internal/test'
import { Result, TaggedError } from '@pluxel/core/better-result'
import { createArgvRouter } from '@pluxel/commands/argv'
import {
	createCommandClient,
	openCapnwebSession,
	readCommandFailure,
	type CommandApiErrors,
	type CommandGatewayCatalogRpc,
	type CommandGatewayRpc,
} from '@pluxel/commands/capnweb'
import { Type, type Static } from '@pluxel/commands/typebox'
import {
	Commands,
	DependencyError,
	ForbiddenError as CommandForbiddenError,
	commands,
	createCommandGateway,
	defineCommandSpec,
	definePluginCommands,
	defineCallContext,
	defineCommandApi,
	type CommandInvocationEvent,
	type HostCommandCallOptions,
} from '@pluxel/commands/pluxel'
import {
	createPermContext,
	defineRootPermissionScope,
	definePluginPermissions,
	ForbiddenError,
	Perm,
	PermissionEngine,
	PermissionEngineError,
	permissions,
	permContext,
} from '@pluxel/services/permissions'
import { createServiceInternalTestHost } from '@pluxel/services/internal/test'
import { newMessagePortRpcSession } from 'capnweb'
import { expect, expectTypeOf, it, vi } from 'vitest'
import { lowerTestPlugin, lowerTestPluginRef } from '../helpers/lowered-plugin'

const input = Type.Object({ project: Type.String() })
const output = Type.String()
it('admits each call against a live policy and generation, preserving CLI source across the asynchronous check', async () => {
	const onInvoke = vi.fn<(event: CommandInvocationEvent) => void>()
	const tenant = defineRootPermissionScope('request.tenant', String)
	await using host = await createServiceInternalTestHost({
		services: [commands({ onInvoke }), permissions({ scopes: [tenant] })],
	})
	let revision = 0
	let afterDecision: (() => void) | undefined
	let generation = 0
	const grants = new Map([
		['user:alice', 'A'],
		['user:bob', 'B'],
	])
	const reads: string[] = []
	const checks: string[] = []
	let gate:
		| { entered: PromiseWithResolvers<AbortSignal>; release: PromiseWithResolvers<void> }
		| undefined
	function pauseNextCheck() {
		return (gate = {
			entered: Promise.withResolvers<AbortSignal>(),
			release: Promise.withResolvers<void>(),
		})
	}

	@Plugin()
	class Reports extends BasePlugin {
		static readonly perms = definePluginPermissions(Reports, {
			scopes: {
				project: { type: String },
			},
			actions: {
				read: {
					description: 'Read project reports',
					defaultEffect: 'deny',
					scopes: ['project', tenant],
				},
			},
		})
		private readonly perm = this.ctx.service(Perm)
		private readonly generation = ++generation
		async read(project: string, caller: Perm.Context, cliSource?: string | readonly string[]) {
			const scoped = caller.with(Reports.perms.scopes.project, project)
			const view = await this.perm.access(scoped)
			const allowed = view.can(Reports.perms.actions.read)
			caller.signal?.throwIfAborted()
			if (!view.isFresh)
				throw new PermissionEngineError({
					reason: 'stale_view',
					message: 'Permission changed during admission',
				})
			if (!allowed) return Result.err(new ForbiddenError({ message: 'Permission denied' }))
			reads.push(project)
			return Result.ok(String(cliSource ?? this.generation) + '/' + project)
		}
		override init() {
			this.perm.register(Reports.perms)
			this.ctx
				.service(Commands)
				.register(reportCommands.read, ({ project }, ctx) =>
					this.read(project, ctx.caller, ctx.cli?.raw),
				)
		}
	}
	const reportCommands = definePluginCommands(lowerTestPluginRef(Reports), {
		read: defineCommandSpec({
			description: 'Read the project',
			input,
			output,
			context: { caller: permContext },
		}),
	})
	const readReport = reportCommands.read
	@Plugin()
	class Policy extends BasePlugin {
		override init() {
			const snapshot = (caller: Perm.Context): PermissionEngine.View => {
				const at = revision
				const resource = caller.get(Reports.perms.scopes.project)
				const grant = grants.get(caller.subjectKey)
				return {
					policyRevision: at,
					expiresAt: null,
					get isFresh() {
						return revision === at
					},
					can: (action) => {
						const allowed =
							action.action === 'read' && resource === grant && caller.get(tenant) === 'north'
						afterDecision?.()
						return allowed
					},
				}
			}
			this.ctx.service(PermissionEngine).provide({
				can: async (action, caller) => snapshot(caller).can(action),
				access: async (caller) => {
					checks.push(caller.subjectKey)
					const view = snapshot(caller)
					const pending = gate
					if (pending) {
						gate = undefined
						pending.entered.resolve(caller.signal!)
						await pending.release.promise
					}
					return view
				},
			})
		}
	}
	lowerTestPlugin(Policy)
	const [, reports] = await host.start([Policy.nodeAddress(), Reports.nodeAddress()] as const)
	const catalog = host.ctx.service(Commands)
	const descriptor = catalog.snapshot().descriptors.find((d) => d.name === readReport.name)!
	const alice = createPermContext('user:alice', { scopes: [tenant.of('north')] })
	const bob = createPermContext('user:bob', { scopes: [tenant.of('north')] })
	const aliceEntries = [permContext.of(alice)] as const
	const bobEntries = [permContext.of(bob)] as const
	const invokeAsAlice = (candidate: { project: string }, call?: HostCommandCallOptions) =>
		catalog.execute(readReport, candidate, { ...call, context: aliceEntries })
	expect(await catalog.execute(descriptor, { project: 'A' })).toMatchObject({
		error: { _tag: 'ContextRequiredError', missing: ['permissions.context'] },
	})
	const otherKey = defineCallContext<Perm.Context>(permContext.name)
	expect(
		await catalog.execute(descriptor, { project: 'A' }, { context: [otherKey.of(alice)] }),
	).toMatchObject({ error: { _tag: 'ContextRequiredError' } })
	expect(checks).toEqual([])
	expect(reads).toEqual([])
	expect(descriptor.requiredContexts).toEqual([permContext.name])
	const router = createArgvRouter<HostCommandCallOptions>()
	using _mount = router.bind(
		{
			name: descriptor.name,
			descriptor,
			execute: (data: Static<typeof input>, run) =>
				catalog.execute(readReport, data, { ...run, context: aliceEntries }),
		},
		{ routes: ['report'] },
	)
	const match = router.resolve('report --project A')!
	const wait = pauseNextCheck()
	const first = match.command.execute(match.candidate, {
		cli: { raw: match.raw, route: match.route },
	})
	await wait.entered.promise
	// Same command, same caller, opposite outcome. The second invocation finishes first.
	await expect(invokeAsAlice({ project: 'B' })).resolves.toMatchObject({
		error: { _tag: 'ForbiddenError' },
	})
	expect(
		await catalog.execute(readReport, { project: 'B' }, { context: bobEntries }),
	).toMatchObject({
		status: 'ok',
		value: '1/B',
	})
	expect(
		await catalog.execute(readReport, { project: 'A' }, { context: bobEntries }),
	).toMatchObject({
		error: { _tag: 'ForbiddenError' },
	})
	wait.release.resolve()
	expect(await first).toMatchObject({ status: 'ok', value: 'report --project A/A' })
	const events = onInvoke.mock.calls
		.map(([event]) => event)
		.filter((event) => event.get(permContext) === alice)
	const [firstStart, secondStart] = events
	expect(firstStart!.invocationId).not.toBe(secondStart!.invocationId)
	expect(events).toMatchObject([
		{ phase: 'start' },
		{ phase: 'start' },
		{ phase: 'finish', invocationId: secondStart!.invocationId, outcome: 'ForbiddenError' },
		{ phase: 'finish', invocationId: firstStart!.invocationId, outcome: 'ok' },
	])

	const api = defineCommandApi({ reports: { read: readReport } })
	const gateway = await createCommandGateway(api, { catalog: true })
	expect(gateway.manifest.commands[0]?.requiredContexts).toEqual(descriptor.requiredContexts)
	const { port1, port2 } = new MessageChannel()
	try {
		using root = openCapnwebSession(gateway, catalog, { context: aliceEntries })
		using _server = newMessagePortRpcSession(port1, root)
		using rpc = createCommandClient<typeof api>(
			newMessagePortRpcSession<CommandGatewayCatalogRpc>(port2),
		)
		using retained = rpc.dup()
		const sibling = rpc.dup()
		sibling[Symbol.dispose]()
		expect(await retained.invoke('reports.read', { project: 'A' })).toBe('1/A')
		const count = reads.length
		const revoking = pauseNextCheck()
		const pending = retained.invoke('reports.read', { project: 'A' }).then(
			(value) => value,
			(error) => readCommandFailure(error)?._tag,
		)
		await revoking.entered.promise
		grants.delete('user:alice')
		revision++
		revoking.release.resolve()
		expect(await pending).toBe('ForbiddenError')
		const denied = await invokeAsAlice({ project: 'A' })
		expect(denied.isErr() && CommandForbiddenError.is(denied.error)).toBe(true)
		expect(reads).toHaveLength(count)
		grants.set('user:alice', 'A')
		revision++

		afterDecision = () => {
			revision++
			afterDecision = undefined
		}
		const stale = await invokeAsAlice({ project: 'A' })
		expect(stale.isErr() && DependencyError.is(stale.error)).toBe(true)
		expect(stale).toMatchObject({
			error: { _tag: 'DependencyError', cause: { reason: 'stale_view' } },
		})
		expect(reads).toHaveLength(count)

		const cancelling = pauseNextCheck()
		const abort = new AbortController()
		const cancelled = invokeAsAlice({ project: 'A' }, { signal: abort.signal })
		await cancelling.entered.promise
		abort.abort()
		cancelling.release.resolve()
		expect(await cancelled).toMatchObject({ error: { _tag: 'AbortedError' } })
		expect(reads).toHaveLength(count)

		const inbound = pauseNextCheck()
		const callerAbort = new AbortController()
		const cancellableCaller = alice.withSignal(callerAbort.signal)
		const cancelledByCaller = catalog.execute(
			readReport,
			{ project: 'A' },
			{
				context: [permContext.of(cancellableCaller)],
			},
		)
		const boundSignal = await inbound.entered.promise
		callerAbort.abort()
		inbound.release.resolve()
		expect(boundSignal.aborted).toBe(true)
		expect(await cancelledByCaller).toMatchObject({ error: { _tag: 'AbortedError' } })
		expect(reads).toHaveLength(count)

		const timing = pauseNextCheck()
		const timed = invokeAsAlice({ project: 'A' }, { signal: AbortSignal.timeout(20) })
		const timedSignal = await timing.entered.promise
		await new Promise<void>((resolve) =>
			timedSignal.aborted
				? resolve()
				: timedSignal.addEventListener('abort', () => resolve(), { once: true }),
		)
		timing.release.resolve()
		expect(timedSignal.aborted).toBe(true)
		expect(await timed).toMatchObject({ error: { _tag: 'TimeoutError' } })
		expect(reads).toHaveLength(count)

		const changing = pauseNextCheck()
		const candidate = { project: 'A' }
		const fromPlugin = reports.read(candidate.project, alice)
		await changing.entered.promise
		candidate.project = 'B'
		changing.release.resolve()
		expect(await fromPlugin).toMatchObject({ status: 'ok', value: '1/A' })

		const stopping = pauseNextCheck()
		const inFlight = invokeAsAlice({ project: 'A' })
		const stopSignal = await stopping.entered.promise
		const aborted = new Promise<void>((resolve) =>
			stopSignal.addEventListener('abort', () => resolve(), { once: true }),
		)
		const stopped = host.stop(Reports.nodeAddress())
		await aborted
		stopping.release.resolve()
		expect(await inFlight).toMatchObject({ error: { _tag: 'AbortedError' } })
		await stopped
		expect(await invokeAsAlice({ project: 'A' })).toMatchObject({
			error: { _tag: 'CommandNotFoundError' },
		})
		await expect(reports.read('A', alice)).rejects.toMatchObject({ reason: 'not_ready' })
		await host.start(Reports.nodeAddress())
		expect(await invokeAsAlice({ project: 'A' })).toMatchObject({ status: 'ok', value: '2/A' })
		expect(await retained.invoke('reports.read', { project: 'A' })).toBe('2/A')
		await host.stop(Policy.nodeAddress())
		expect(await invokeAsAlice({ project: 'A' })).toMatchObject({
			error: { _tag: 'DependencyError', cause: { reason: 'not_ready' } },
		})
	} finally {
		port1.close()
		port2.close()
	}
})

it('keeps static command registration with the declaring plugin', async () => {
	await using host = await createServiceInternalTestHost({ services: [commands()] })
	@Plugin()
	class Issuer extends BasePlugin {}
	const issued = definePluginCommands(lowerTestPluginRef(Issuer), {
		read: defineCommandSpec({ description: 'Read', input, output }),
	})
	await host.start(Issuer.nodeAddress())
	@Plugin()
	class Republisher extends BasePlugin {
		override init() {
			expect(() =>
				this.ctx.service(Commands).register(issued.read, ({ project }) => Result.ok(project)),
			).toThrow(expect.objectContaining({ _tag: 'CommandConfigError' }))
		}
	}
	lowerTestPlugin(Republisher)
	await host.start(Republisher.nodeAddress())
	expect(host.commands.snapshot().descriptors).toHaveLength(0)
})

it('shares a scoped business method and its domain errors across direct and command calls', async () => {
	await using host = await createServiceInternalTestHost({
		services: [commands(), permissions()],
	})
	const multiInput = Type.Object({
		workspace: Type.String(),
		report: Type.Object({ project: Type.String() }),
	})
	const seen: { workspace: string | undefined; project: string | undefined }[] = []
	class ProjectNotFound extends TaggedError('project_not_found')<{
		readonly project: string
		readonly message: string
	}> {
		override readonly name = 'ProjectNotFound'
		readonly code = 'project_not_found'
	}
	const missing = new ProjectNotFound({ project: 'absent', message: 'Project does not exist' })

	@Plugin()
	class MultiScopeReports extends BasePlugin {
		static readonly perms = definePluginPermissions(MultiScopeReports, {
			scopes: {
				workspace: { type: String },
				project: { type: String },
			},
			actions: {
				read: {
					description: 'Read scoped report',
					defaultEffect: 'deny',
					scopes: ['workspace', 'project'],
				},
			},
		})
		private readonly perm = this.ctx.service(Perm)
		async read(workspace: string, project: string, caller: Perm.Context) {
			const scoped = caller.with(
				MultiScopeReports.perms.scopes.workspace.of(workspace),
				MultiScopeReports.perms.scopes.project.of(project),
			)
			const allowed = await this.perm.can(MultiScopeReports.perms.actions.read, scoped)
			if (!allowed) return Result.err(new ForbiddenError({ message: 'Permission denied' }))
			if (project === missing.project) return Result.err(missing)
			return Result.ok(`${workspace}/${project}`)
		}
		override init() {
			this.perm.register(MultiScopeReports.perms)
			this.ctx.service(Commands).register(multiCommands, {
				read: ({ workspace, report }, ctx) => this.read(workspace, report.project, ctx.caller),
			})
		}
	}
	const multiCommands = definePluginCommands(lowerTestPluginRef(MultiScopeReports), {
		read: defineCommandSpec({
			description: 'Read report with two scopes',
			input: multiInput,
			output,
			context: { caller: permContext },
			errors: [ProjectNotFound],
		}),
	})

	@Plugin()
	class MultiPolicy extends BasePlugin {
		override init() {
			this.ctx.service(PermissionEngine).provide({
				can: async (action, caller) => {
					const workspace = caller.get(MultiScopeReports.perms.scopes.workspace)
					const project = caller.get(MultiScopeReports.perms.scopes.project)
					seen.push({ workspace, project })
					return action.action === 'read' && workspace === 'hq' && project !== 'beta'
				},
				access: async () => {
					throw new Error('The report uses a single permission check')
				},
			})
		}
	}

	lowerTestPlugin(MultiPolicy)
	const [, reports] = await host.start([
		MultiPolicy.nodeAddress(),
		MultiScopeReports.nodeAddress(),
	] as const)

	const alice = createPermContext('user:alice')
	const context = [permContext.of(alice)] as const
	expect(await reports.read('hq', 'alpha', alice)).toMatchObject({
		status: 'ok',
		value: 'hq/alpha',
	})
	expect(await reports.read('hq', 'beta', alice)).toMatchObject({
		error: { _tag: 'ForbiddenError' },
	})
	const definition = multiCommands.read
	expect(
		await host.commands.execute(
			definition,
			{ workspace: 'hq', report: { project: 'alpha' } },
			{
				context,
			},
		),
	).toMatchObject({ status: 'ok', value: 'hq/alpha' })
	const absent = await host.commands.execute(
		definition,
		{ workspace: 'hq', report: { project: 'absent' } },
		{ context },
	)
	expect(absent.isErr() && absent.error).toBe(missing)
	const api = defineCommandApi({ reports: { read: definition } })
	const gateway = await createCommandGateway(api)
	const { port1, port2 } = new MessageChannel()
	try {
		using root = openCapnwebSession(gateway, host.ctx.service(Commands), { context })
		using _server = newMessagePortRpcSession(port1, root)
		using rpc = createCommandClient<typeof api>(newMessagePortRpcSession<CommandGatewayRpc>(port2))
		type Failures = CommandApiErrors<typeof api>['reports.read']
		const error = await rpc
			.invoke('reports.read', { workspace: 'hq', report: { project: 'absent' } })
			.catch((caught: unknown): unknown => caught)
		const failure = readCommandFailure<Failures>(error)
		expect(failure).toEqual({
			_tag: 'CommandRejectedError',
			reason: 'project_not_found',
			message: missing.message,
			details: { project: 'absent' },
		})
		if (failure?._tag !== 'CommandRejectedError' || failure.reason !== 'project_not_found')
			throw new Error('Expected a declared ProjectNotFound failure')
		expectTypeOf(failure.details.project).toEqualTypeOf<string>()
	} finally {
		port1.close()
		port2.close()
	}
	expect(seen).toEqual([
		{ workspace: 'hq', project: 'alpha' },
		{ workspace: 'hq', project: 'beta' },
		{ workspace: 'hq', project: 'alpha' },
		{ workspace: 'hq', project: 'absent' },
		{ workspace: 'hq', project: 'absent' },
	])
})
