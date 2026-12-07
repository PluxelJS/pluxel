import { BasePlugin, Plugin } from '@pluxel/core/internal/test'
import { Result } from '@pluxel/commands'
import { createArgvRouter } from '@pluxel/commands/argv'
import { compileCommandExports, readCommandFailure } from '@pluxel/commands/capnweb'
import { obj, Type } from '@pluxel/commands/typebox'
import {
	Commands,
	commands,
	selectCommandExports,
	type HostCommandCall,
} from '@pluxel/services/commands'
import {
	bindCommandCaller,
	createContext,
	definePerm,
	Perm,
	PermissionEngine,
	permissions,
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
	const onInvoke = vi.fn()
	await using host = await createTestHost({
		services: [commands({ onInvoke }), permissions()],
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
					scopes: ['report.project'],
				},
			},
		})
		private readonly perm = this.ctx.service(Perm)
		private readonly registered = this.perm.register(Reports.perms)
		private readonly generation = ++generation
		readonly read = this.perm.protect({
			action: this.registered.actions['report.read'],
			scope: { key: this.registered.scopes['report.project'], fromInput: 'project' },
			execute: ({ project }: { project: string }, run) => {
				reads.push(project)
				return Result.ok(String(run.cli?.raw ?? this.generation) + '/' + project)
			},
		})
		override init() {
			return this.ctx.service(Commands).register({
				name: 'report.read',
				description: 'Read the project',
				input,
				output,
				operation: this.read,
			}).dispose
		}
	}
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
						const allowed = action.action === 'report.read' && resource === grant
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
	const alice = bindCommandCaller(catalog, createContext('user:alice'))
	const bob = bindCommandCaller(catalog, createContext('user:bob'))
	expect(checks).toEqual([])
	expect(await catalog.execute(target, { project: 'A' })).toMatchObject({
		error: { code: 'CALLER_REQUIRED' },
	})
	expect(reads).toEqual([])
	const descriptor = catalog.snapshot().descriptors.find((d) => d.name === target.name)!
	expect(descriptor.access).toMatchObject({
		kind: 'permission',
		action: 'report.read',
		scope: { key: Reports.perms.scopes['report.project'].scopeId, fromInput: 'project' },
	})
	const router = createArgvRouter<HostCommandCall>()
	using _mount = router.bind(
		{ name: target.name, descriptor, execute: (data, run) => alice(target, data, run) },
		{ routes: ['report'] },
	)
	const match = router.resolve('report --project A')!
	const wait = pauseNextCheck()
	const first = match.command.execute(match.candidate, {
		cli: { raw: match.raw, route: match.route },
	})
	await wait.entered.promise
	expect(await bob(target, { project: 'B' })).toMatchObject({ status: 'ok', value: '1/B' })
	expect(await bob(target, { project: 'A' })).toMatchObject({ error: { code: 'FORBIDDEN' } })
	wait.release.resolve()
	expect(await first).toMatchObject({ status: 'ok', value: 'report --project A/A' })
	expect(onInvoke).toHaveBeenCalledWith(
		expect.objectContaining({ phase: 'finish', subjectKey: 'user:alice', outcome: 'ok' }),
	)

	const selection = () =>
		selectCommandExports(catalog.snapshot(), [
			{ node: target.node, group: 'reports', members: { read: target.name } },
		])
	const publication = await compileCommandExports(selection(), { discovery: true })
	expect(publication.manifest.commands[0].access).toEqual(descriptor.access)
	const { port1, port2 } = new MessageChannel()
	try {
		using root = publication.openSession(alice, { current: selection })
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
			(error) => readCommandFailure(error)?.code,
		)
		await revoking.entered.promise
		grants.delete('user:alice')
		revision++
		revoking.release.resolve()
		expect(await pending).toBe('FORBIDDEN')
		expect(await alice(target, { project: 'A' })).toMatchObject({ error: { code: 'FORBIDDEN' } })
		expect(reads).toHaveLength(count)
		grants.set('user:alice', 'A')
		revision++

		afterDecision = () => {
			revision++
			afterDecision = undefined
		}
		expect(await alice(target, { project: 'A' })).toMatchObject({ error: { code: 'DEPENDENCY' } })
		expect(reads).toHaveLength(count)

		const cancelling = pauseNextCheck()
		const abort = new AbortController()
		const cancelled = alice(target, { project: 'A' }, { signal: abort.signal })
		await cancelling.entered.promise
		abort.abort()
		cancelling.release.resolve()
		expect(await cancelled).toMatchObject({ error: { code: 'ABORTED' } })
		expect(reads).toHaveLength(count)

		const timing = pauseNextCheck()
		const deadlineMs = Date.now() + 60_000
		const timed = alice(target, { project: 'A' }, { deadlineMs })
		await timing.entered.promise
		const clock = vi.spyOn(Date, 'now').mockReturnValue(deadlineMs)
		try {
			timing.release.resolve()
			expect(await timed).toMatchObject({ error: { code: 'TIMEOUT' } })
		} finally {
			clock.mockRestore()
		}
		expect(reads).toHaveLength(count)

		const direct = reports.read
		const changing = pauseNextCheck()
		const candidate = { project: 'A' }
		const fromPlugin = direct.execute(candidate, createContext('user:alice'))
		await changing.entered.promise
		candidate.project = 'B'
		changing.release.resolve()
		expect(await fromPlugin).toMatchObject({ status: 'ok', value: '1/A' })

		const stopping = pauseNextCheck()
		const inFlight = alice(target, { project: 'A' })
		const stopSignal = await stopping.entered.promise
		const aborted = new Promise<void>((resolve) =>
			stopSignal.addEventListener('abort', () => resolve(), { once: true }),
		)
		const stopped = host.stop(Reports.nodeAddress())
		await aborted
		stopping.release.resolve()
		expect(await inFlight).toMatchObject({ error: { code: 'ABORTED' } })
		await stopped
		expect(await alice(target, { project: 'A' })).toMatchObject({
			error: { code: 'COMMAND_NOT_FOUND' },
		})
		expect(await direct.execute({ project: 'A' }, createContext('user:alice'))).toMatchObject({
			error: { code: 'FORBIDDEN' },
		})
		await host.start(Reports.nodeAddress())
		expect(await alice(target, { project: 'A' })).toMatchObject({ status: 'ok', value: '2/A' })
		expect(await retained.read({ project: 'A' })).toBe('2/A')
		await host.stop(Policy.nodeAddress())
		expect(await alice(target, { project: 'A' })).toMatchObject({ error: { code: 'DEPENDENCY' } })
	} finally {
		port1.close()
		port2.close()
	}
})

it('rejects malformed resource declarations and publication under another owner', async () => {
	await using host = await createTestHost({
		services: [commands(), permissions({ mode: 'allow-all' })],
	})
	@Plugin()
	class Issuer extends BasePlugin {
		static readonly perms = definePerm.plugin(Issuer, {
			scopes: {
				'report.project': { type: String },
			},
			actions: {
				'report.read': { description: 'Read project reports', defaultEffect: 'deny' },
			},
		})
		private readonly perm = this.ctx.service(Perm)
		private readonly registered = this.perm.register(Issuer.perms)
		readonly read = this.perm.protect({
			action: this.registered.actions['report.read'],
			scope: { key: this.registered.scopes['report.project'], fromInput: 'project' },
			execute: ({ project }: { project: string }) => Result.ok(project),
		})
		override init() {
			const base = {
				action: this.registered.actions['report.read'],
				execute: () => Result.ok('ok'),
			}
			expect(() => this.perm.protect({ ...base, scopes: [] } as never)).toThrow('scopes')
			expect(() => this.perm.protect({ ...base, scope: null } as never)).toThrow('scope')
		}
	}
	lowerTestPlugin(Issuer)
	const issuer = await host.start(Issuer.nodeAddress())
	expect(Object.isFrozen(Object.getPrototypeOf(issuer.read))).toBe(true)
	@Plugin()
	class Republisher extends BasePlugin {
		override init() {
			expect(() =>
				this.ctx.service(Commands).register({
					name: 'reports.read',
					description: 'Read',
					input,
					output,
					operation: issuer.read,
				}),
			).toThrow('owned by this Plugin generation')
		}
	}
	lowerTestPlugin(Republisher)
	await host.start(Republisher.nodeAddress())
	expect(host.commands.snapshot().descriptors).toHaveLength(0)
})
