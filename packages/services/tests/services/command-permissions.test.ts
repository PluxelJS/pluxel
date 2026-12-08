import { BasePlugin, Plugin } from '@pluxel/core/internal/test'
import { TaggedError } from '@pluxel/core/better-result'
import { ForbiddenError, Result, type Wire } from '@pluxel/commands'
import { createArgvRouter } from '@pluxel/commands/argv'
import { compileCommandExports, readCommandFailure } from '@pluxel/commands/capnweb'
import { obj, Type } from '@pluxel/commands/typebox'
import {
	Commands,
	commands,
	defineCommands,
	defineCommandContext,
	selectCommandExports,
	type CommandInvocationEvent,
	type HostCommandCall,
} from '@pluxel/services/commands'
import {
	createContext,
	definePerm,
	Perm,
	PermissionEngine,
	PermissionEngineError,
	permissions,
	permContext,
} from '@pluxel/services/permissions'
import { createTestHost } from '@pluxel/test'
import { newMessagePortRpcSession, type RpcTarget } from 'capnweb'
import { expect, it, vi } from 'vitest'
import { lowerTestPlugin } from '../helpers/lowered-plugin'

const input = obj({ project: Type.String() })
const output = Type.String()
interface Groups extends RpcTarget {
	readonly reports: ReportsGroup
}
interface ReportsGroup extends RpcTarget {
	read(input: { project: string }): Promise<string>
}

it('admits each call against a live policy and generation, preserving CLI source across the asynchronous check', async () => {
	const onInvoke = vi.fn<(event: CommandInvocationEvent) => void>()
	const tenant = definePerm.rootScope('request.tenant', String)
	await using host = await createTestHost({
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
		static readonly perms = definePerm.plugin(Reports, {
			scopes: {
				'report.project': { type: String },
			},
			actions: {
				'report.read': {
					description: 'Read project reports',
					defaultEffect: 'deny',
					scopes: ['report.project', tenant],
				},
			},
		})
		private readonly perm = this.ctx.service(Perm)
		private readonly registered = this.perm.register(Reports.perms)
		private readonly generation = ++generation
		async read(project: string, caller: Perm.Context, cliSource?: string | readonly string[]) {
			const scoped = caller.with(this.registered.scopes['report.project'], project)
			const view = await this.perm.access(scoped)
			const allowed = view.can(this.registered.actions['report.read'])
			caller.signal?.throwIfAborted()
			if (!view.isFresh)
				throw new PermissionEngineError('STALE_VIEW', 'Permission changed during admission')
			if (!allowed) return Result.err(new ForbiddenError({ message: 'Permission denied' }))
			reads.push(project)
			return Result.ok(String(cliSource ?? this.generation) + '/' + project)
		}
		override init() {
			return this.ctx
				.service(Commands)
				.register(reportCommands['report.read'], ({ project }, ctx) =>
					this.read(project, ctx.caller, ctx.cli?.raw),
				).dispose
		}
	}
	const reportCommands = defineCommands.plugin(Reports, {
		'report.read': {
			description: 'Read the project',
			input,
			output,
			context: { caller: permContext },
		},
	})
	const readReport = reportCommands['report.read']
	@Plugin()
	class Policy extends BasePlugin {
		override init() {
			const snapshot = (caller: Perm.Context): PermissionEngine.View => {
				const at = revision
				const resource = caller.get(Reports.perms.scopes['report.project'])
				const grant = grants.get(caller.subjectKey)
				return {
					policyRevision: at,
					expiresAt: null,
					get isFresh() {
						return revision === at
					},
					can: (action) => {
						const allowed =
							action.action === 'report.read' &&
							resource === grant &&
							caller.get(tenant) === 'north'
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
	lowerTestPlugin(Reports)
	const [, reports] = await host.start([Policy.nodeAddress(), Reports.nodeAddress()] as const)
	const catalog = host.commands
	const target = { node: Reports.nodeAddress(), name: 'report.read' }
	const alice = createContext('user:alice', { scopes: [tenant.of('north')] })
	const bob = createContext('user:bob', { scopes: [tenant.of('north')] })
	const aliceEntries = [permContext.of(alice)] as const
	const bobEntries = [permContext.of(bob)] as const
	const invokeAsAlice = (candidate: { project: string }, call?: HostCommandCall) =>
		catalog.execute(readReport, candidate, { ...call, context: aliceEntries })
	expect(await catalog.execute(target, { project: 'A' })).toMatchObject({
		error: { _tag: 'ContextRequiredError', missing: ['permissions.context'] },
	})
	const otherKey = defineCommandContext<Perm.Context>(permContext.name)
	expect(
		await catalog.execute(target, { project: 'A' }, { context: [otherKey.of(alice)] }),
	).toMatchObject({ error: { _tag: 'ContextRequiredError' } })
	expect(checks).toEqual([])
	expect(reads).toEqual([])
	const descriptor = catalog.snapshot().descriptors.find((d) => d.name === target.name)!
	expect(descriptor.requiredContexts).toEqual([permContext.name])
	const router = createArgvRouter<HostCommandCall>()
	using _mount = router.bind(
		{
			name: target.name,
			descriptor,
			execute: (data: Wire<typeof input>, run) =>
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
	const finished = onInvoke.mock.calls.find(
		([event]) =>
			event.phase === 'finish' && event.get(permContext) === alice && event.outcome === 'ok',
	)
	expect(finished?.[0].get(permContext)).toBe(alice)

	const selection = () =>
		selectCommandExports(catalog.snapshot(), [
			{ node: target.node, group: 'reports', members: { read: target.name } },
		])
	const publication = await compileCommandExports(selection(), { discovery: true })
	expect(publication.manifest.commands[0]?.requiredContexts).toEqual(descriptor.requiredContexts)
	const { port1, port2 } = new MessageChannel()
	try {
		using root = publication.openSession(
			({ node, name }, candidate, run) =>
				catalog.execute({ node, name }, candidate, { ...run, context: aliceEntries }),
			{ current: selection },
		)
		using _server = newMessagePortRpcSession(port1, root)
		using rpc = newMessagePortRpcSession<Groups>(port2)
		using retained = await rpc.reports
		const sibling = await rpc.reports
		sibling[Symbol.dispose]()
		expect(await retained.read({ project: 'A' })).toBe('1/A')
		const count = reads.length
		const revoking = pauseNextCheck()
		const pending = retained.read({ project: 'A' }).then(
			(value) => value,
			(error) => readCommandFailure(error)?._tag,
		)
		await revoking.entered.promise
		grants.delete('user:alice')
		revision++
		revoking.release.resolve()
		expect(await pending).toBe('ForbiddenError')
		expect(await invokeAsAlice({ project: 'A' })).toMatchObject({
			error: { _tag: 'ForbiddenError' },
		})
		expect(reads).toHaveLength(count)
		grants.set('user:alice', 'A')
		revision++

		afterDecision = () => {
			revision++
			afterDecision = undefined
		}
		expect(await invokeAsAlice({ project: 'A' })).toMatchObject({
			error: { _tag: 'DependencyError', cause: { code: 'STALE_VIEW' } },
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

		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
		try {
			const timing = pauseNextCheck()
			const timed = invokeAsAlice({ project: 'A' }, { deadlineMs: Date.now() + 1_000 })
			const timedSignal = await timing.entered.promise
			await vi.advanceTimersByTimeAsync(1_000)
			timing.release.resolve()
			expect(timedSignal.aborted).toBe(true)
			expect(await timed).toMatchObject({ error: { _tag: 'TimeoutError' } })
		} finally {
			vi.useRealTimers()
		}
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
		await expect(reports.read('A', alice)).rejects.toMatchObject({ code: 'NOT_READY' })
		await host.start(Reports.nodeAddress())
		expect(await invokeAsAlice({ project: 'A' })).toMatchObject({ status: 'ok', value: '2/A' })
		expect(await retained.read({ project: 'A' })).toBe('2/A')
		await host.stop(Policy.nodeAddress())
		expect(await invokeAsAlice({ project: 'A' })).toMatchObject({
			error: { _tag: 'DependencyError', cause: { code: 'NOT_READY' } },
		})
	} finally {
		port1.close()
		port2.close()
	}
})

it('keeps static command registration with the declaring plugin', async () => {
	await using host = await createTestHost({ services: [commands()] })
	@Plugin()
	class Issuer extends BasePlugin {}
	const issued = defineCommands.plugin(Issuer, {
		'report.read': { description: 'Read', input, output },
	})
	lowerTestPlugin(Issuer)
	await host.start(Issuer.nodeAddress())
	@Plugin()
	class Republisher extends BasePlugin {
		override init() {
			expect(() =>
				this.ctx
					.service(Commands)
					.register(issued['report.read'], ({ project }) => Result.ok(project)),
			).toThrow(expect.objectContaining({ code: 'COMMAND_CONFIG' }))
		}
	}
	lowerTestPlugin(Republisher)
	await host.start(Republisher.nodeAddress())
	expect(host.commands.snapshot().descriptors).toHaveLength(0)
})

it('shares a scoped business method and its domain errors across direct and command calls', async () => {
	await using host = await createTestHost({
		services: [commands(), permissions()],
	})
	const multiInput = obj({ workspace: Type.String(), report: obj({ project: Type.String() }) })
	const seen: { workspace: string | undefined; project: string | undefined }[] = []
	class ProjectNotFound extends TaggedError('ProjectNotFound')<{
		readonly project: string
		readonly message: string
	}> {}
	const missing = new ProjectNotFound({ project: 'absent', message: 'Project does not exist' })

	@Plugin()
	class MultiScopeReports extends BasePlugin {
		static readonly perms = definePerm.plugin(MultiScopeReports, {
			scopes: {
				workspace: { type: String },
				project: { type: String },
			},
			actions: {
				'report.read': {
					description: 'Read scoped report',
					defaultEffect: 'deny',
					scopes: ['workspace', 'project'],
				},
			},
		})
		private readonly perm = this.ctx.service(Perm)
		private readonly registered = this.perm.register(MultiScopeReports.perms)
		async read(workspace: string, project: string, caller: Perm.Context) {
			const scoped = caller.with(
				this.registered.scopes.workspace.of(workspace),
				this.registered.scopes.project.of(project),
			)
			const allowed = await this.perm.can(this.registered.actions['report.read'], scoped)
			if (!allowed) return Result.err(new ForbiddenError({ message: 'Permission denied' }))
			if (project === missing.project) return Result.err(missing)
			return Result.ok(`${workspace}/${project}`)
		}
		override init() {
			return this.ctx.service(Commands).register(multiCommands, {
				'report.multi': ({ workspace, report }, ctx) =>
					this.read(workspace, report.project, ctx.caller),
			}).dispose
		}
	}
	const multiCommands = defineCommands.plugin(MultiScopeReports, {
		'report.multi': {
			description: 'Read report with two scopes',
			input: multiInput,
			output,
			context: { caller: permContext },
			errors: [ProjectNotFound],
		},
	})

	@Plugin()
	class MultiPolicy extends BasePlugin {
		override init() {
			this.ctx.service(PermissionEngine).provide({
				can: async (action, caller) => {
					const workspace = caller.get(MultiScopeReports.perms.scopes.workspace)
					const project = caller.get(MultiScopeReports.perms.scopes.project)
					seen.push({ workspace, project })
					return action.action === 'report.read' && workspace === 'hq' && project !== 'beta'
				},
				access: async () => {
					throw new Error('The report uses a single permission check')
				},
			})
		}
	}

	lowerTestPlugin(MultiPolicy)
	lowerTestPlugin(MultiScopeReports)
	const [, reports] = await host.start([
		MultiPolicy.nodeAddress(),
		MultiScopeReports.nodeAddress(),
	] as const)

	const alice = createContext('user:alice')
	const context = [permContext.of(alice)] as const
	expect(await reports.read('hq', 'alpha', alice)).toMatchObject({
		status: 'ok',
		value: 'hq/alpha',
	})
	expect(await reports.read('hq', 'beta', alice)).toMatchObject({
		error: { _tag: 'ForbiddenError' },
	})
	const definition = multiCommands['report.multi']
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
	expect(seen).toEqual([
		{ workspace: 'hq', project: 'alpha' },
		{ workspace: 'hq', project: 'beta' },
		{ workspace: 'hq', project: 'alpha' },
		{ workspace: 'hq', project: 'absent' },
	])
})
