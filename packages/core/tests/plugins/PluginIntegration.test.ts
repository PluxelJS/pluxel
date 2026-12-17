import { expect, it } from 'vitest'
import * as v from 'valibot'
import {
	BasePlugin,
	PLUXEL_SPEC,
	Plugin,
	PluginPart,
	definePluginRef,
	type PluginInit,
} from '@pluxel/core'
import { createCoreTestHost } from '@pluxel/core/internal/test'

const Connection = v.object({ available: v.boolean() })

@Plugin()
export class AuditDatabase extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { config: Connection }
	private readonly config = this.$use.config(Connection)
	readonly entries: string[] = []

	protected override init() {
		if (!this.config.available) throw new Error('audit database unavailable')
	}

	record(entry: string) {
		this.entries.push(entry)
	}
}

@Plugin()
export class AuditTrail extends BasePlugin {
	readonly sessions = new Set<string>()

	constructor(private readonly database: AuditDatabase) {
		super()
	}

	openSession(source: string) {
		const sessions = this.sessions
		sessions.add(source)
		return () => {
			sessions.delete(source)
		}
	}

	record(entry: string) {
		this.database.record(entry)
	}
}

@Plugin()
export class InvoiceTimeline extends BasePlugin {
	readonly invoices: string[] = []
	add(invoice: string) {
		this.invoices.push(invoice)
	}
}

const Audit = definePluginRef<AuditTrail>()
const Timeline = definePluginRef<InvoiceTimeline>()
let integrationStarts = 0

class LedgerIntegration extends PluginPart<Ledger> {
	private audit?: AuditTrail
	private timeline?: InvoiceTimeline

	protected override init(init: PluginInit) {
		integrationStarts++
		const audit = init.optional(Audit)
		const timeline = init.optional(Timeline)
		this.audit = audit
		this.timeline = timeline
		if (audit) this.ctx.effects.defer(audit.openSession('ledger'))
	}

	record(invoice: string) {
		this.audit?.record(invoice)
		this.timeline?.add(invoice)
	}
}

@Plugin()
export class Ledger extends BasePlugin {
	private readonly integration = this.$use.part(LedgerIntegration)

	post(invoice: string) {
		this.integration.record(invoice)
		return invoice
	}
}

@Plugin()
export class InvoiceApi extends BasePlugin {
	constructor(private readonly ledger: Ledger) {
		super()
	}

	post(invoice: string) {
		return this.ledger.post(invoice)
	}
}

it('keeps invoices available as optional integrations connect, restart and lose a provider', async () => {
	integrationStarts = 0
	await using host = createCoreTestHost()
	const [, offline] = await host.add([Ledger, InvoiceApi])
	expect(offline.post('first')).toBe('first')
	expect(host.isRunning(AuditTrail)).toBe(false)

	await host.commitExpectFail((change) => {
		change.add(AuditDatabase, { initialConfig: { available: false } })
		return change.add(AuditTrail)
	})
	await host.commitExpectFail((change) => change.add(AuditTrail))
	expect(host.require(InvoiceApi)).toBe(offline)

	await host.commit((change) => {
		change.config.patch(AuditDatabase, { available: true })
		return change.add(InvoiceTimeline)
	})
	expect(integrationStarts).toBe(2)
	const audit = host.require(AuditTrail)
	const connected = host.require(InvoiceApi)
	expect(() => offline.post('stale')).toThrow(/stopped|withdrawn/i)
	expect(connected.post('second')).toBe('second')
	expect(audit.sessions).toEqual(new Set(['ledger']))
	expect(host.require(AuditDatabase).entries).toEqual(['second'])
	expect(host.require(InvoiceTimeline).invoices).toEqual(['second'])

	const replacement = await host.restart(AuditTrail)
	expect(audit.sessions.size).toBe(0)
	const reconnected = host.require(InvoiceApi)
	expect(reconnected.post('third')).toBe('third')
	expect(replacement.sessions).toEqual(new Set(['ledger']))
	expect(host.require(AuditDatabase).entries).toEqual(['second', 'third'])

	await host.remove(AuditDatabase)
	expect(host.isRunning(AuditTrail)).toBe(false)
	expect(replacement.sessions.size).toBe(0)
	expect(() => reconnected.post('stale')).toThrow(/stopped|withdrawn/i)
	const disconnected = host.require(InvoiceApi)
	expect(disconnected.post('fourth')).toBe('fourth')
	expect(host.require(InvoiceTimeline).invoices).toEqual(['second', 'third', 'fourth'])
})

it('injects the refreshed optional consumer into a downstream plugin added in the same commit', async () => {
	await using host = createCoreTestHost()
	const offline = await host.add(Ledger)
	await host.add([InvoiceTimeline, InvoiceApi])
	expect(host.require(Ledger)).not.toBe(offline)
	expect(host.require(InvoiceApi).post('connected')).toBe('connected')
	expect(host.require(InvoiceTimeline).invoices).toEqual(['connected'])
})

@Plugin()
class AuditedLedger extends BasePlugin {
	constructor(
		readonly ledger: Ledger,
		readonly trail: AuditTrail,
	) {
		super()
	}
}

it('blocks a deferred start when its required provider failed before the optional decision', async () => {
	await using host = createCoreTestHost()
	const offline = await host.add(Ledger)
	const failed = await host.commitExpectFail((change) => {
		change.add(AuditDatabase, { initialConfig: { available: false } })
		return change.add([AuditTrail, AuditedLedger])
	})
	expect(host.require(Ledger)).toBe(offline)
	expect(failed.lifecycleReport.issues).toContainEqual(
		expect.objectContaining({
			kind: 'dependency_blocked',
			plugin: AuditedLedger.nodeAddress(),
		}),
	)
	await host.commit((change) => change.config.patch(AuditDatabase, { available: true }))
	expect(host.require(AuditedLedger).ledger.post('recovered')).toBe('recovered')
	expect(host.require(AuditDatabase).entries).toEqual(['recovered'])
})
