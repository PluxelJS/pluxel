import { enterOwnerInvocation } from '@pluxel/core/invocation'
import { BasePlugin, Plugin, withCoreInternalTestHost } from '@pluxel/core/internal/test'
import { createOwnerContext } from '../../src/context/context-factory'
import { closeOwnerInvocations, ownerInvocationLifetime } from '../../src/internal'
import {
	admitConsumerInvocation,
	assertConsumerInvocationOpen,
	assertOwnerInvocationOpen,
	closeConsumerInvocations,
	openOwnerInvocationSignal,
	releaseConsumerInvocation,
} from '../../src/internal/owner-invocations'
import { describe, expect, it } from 'vitest'

const ownerDrainOrder: string[] = []
let ownerDrainLease: ReturnType<typeof enterOwnerInvocation> | undefined

@Plugin()
class InvokedPlugin extends BasePlugin {
	override init() {
		ownerDrainLease = enterOwnerInvocation(this.ctx)
		ownerDrainLease.signal.addEventListener(
			'abort',
			() => {
				ownerDrainOrder.push('abort')
				ownerDrainLease?.dispose()
			},
			{ once: true },
		)
		return () => {
			ownerDrainOrder.push('cleanup')
		}
	}
}

describe('owner invocations', () => {
	it('closes admission, aborts active leases, and waits for their release', async () => {
		await withCoreInternalTestHost(async (host) => {
			const owner = createOwnerContext(host.ctx, 'owner')
			const lease = enterOwnerInvocation(owner)
			const reason = new Error('owner stopped')
			const closing = closeOwnerInvocations(owner, reason)
			expect(closing).toBeInstanceOf(Promise)
			if (!closing) throw new Error('active owner close must wait for its lease')

			expect(lease.signal.aborted).toBe(true)
			expect(lease.signal.reason).toBe(reason)
			await expect(
				Promise.race([closing.then(() => 'closed'), Promise.resolve('pending')]),
			).resolves.toBe('pending')
			expect(() => enterOwnerInvocation(owner)).toThrow(reason)

			lease.dispose()
			lease.dispose()
			await closing
		})
	})

	it('releases OwnerInvocationLease automatically via TC39 Symbol.dispose (using)', async () => {
		await withCoreInternalTestHost(async (host) => {
			const owner = createOwnerContext(host.ctx, 'using-owner')
			let leaseSignal!: AbortSignal
			{
				using lease = enterOwnerInvocation(owner)
				leaseSignal = lease.signal
				expect(leaseSignal.aborted).toBe(false)
			}
			// Lease was disposed when leaving the block, so closing completes synchronously.
			expect(closeOwnerInvocations(owner)).toBeUndefined()
			expect(leaseSignal.aborted).toBe(true)
		})
	})

	it('closes an unused owner synchronously without allocating an invocation gate', async () => {
		await withCoreInternalTestHost(async (host) => {
			const owner = createOwnerContext(host.ctx, 'unused-owner')

			expect(closeOwnerInvocations(owner)).toBeUndefined()
			expect(() => enterOwnerInvocation(owner)).toThrow('Plugin owner stopped')
		})
	})

	it('keeps outgoing calls open through owner cleanup and drains them independently', async () => {
		await withCoreInternalTestHost(async (host) => {
			const ctx = createOwnerContext(host.ctx, 'cleanup')
			const withdrawn = new Error('owner withdrawn')
			const disposed = new Error('cleanup finished')
			expect(closeOwnerInvocations(ctx, withdrawn)).toBeUndefined()
			expect(openOwnerInvocationSignal(ctx)).toBeUndefined()
			expect(() => enterOwnerInvocation(ctx)).toThrow(withdrawn)

			assertConsumerInvocationOpen(ctx)
			const call = admitConsumerInvocation(ctx)
			const draining = closeConsumerInvocations(ctx, disposed)
			expect(draining).toBeInstanceOf(Promise)
			expect(() => admitConsumerInvocation(ctx)).toThrow(disposed)
			expect(() => assertOwnerInvocationOpen(ctx)).toThrow(withdrawn)
			releaseConsumerInvocation(call)
			await draining
			expect(() => assertConsumerInvocationOpen(ctx)).toThrow(disposed)
		})
	})

	it('combines call cancellation without closing the owner gate', async () => {
		await withCoreInternalTestHost(async (host) => {
			const owner = createOwnerContext(host.ctx, 'owner')
			const call = new AbortController()
			const lease = enterOwnerInvocation(owner, call.signal)
			call.abort(new Error('request cancelled'))

			expect(lease.signal.aborted).toBe(true)
			lease.dispose()
			const next = enterOwnerInvocation(owner)
			expect(next.signal.aborted).toBe(false)
			next.dispose()
		})
	})

	it('closes an idle gate synchronously and preserves the supplied reason', async () => {
		await withCoreInternalTestHost(async (host) => {
			const owner = createOwnerContext(host.ctx, 'idle-owner')
			const lease = enterOwnerInvocation(owner)
			const lifetime = ownerInvocationLifetime(owner)
			expect(lifetime.closed).toBe(false)
			expect(lifetime.signal).toBe(lease.signal)
			lease.dispose()
			const reason = new Error('idle owner stopped')
			let closedDuringAbort = false
			let admissionError: unknown
			lifetime.signal.addEventListener('abort', () => {
				closedDuringAbort = lifetime.closed
				try {
					enterOwnerInvocation(owner).dispose()
				} catch (error) {
					admissionError = error
				}
			})

			expect(closeOwnerInvocations(owner, reason)).toBeUndefined()
			expect(closedDuringAbort).toBe(true)
			expect(admissionError).toBe(reason)
			expect(lifetime.closed).toBe(true)
			expect(lease.signal.aborted).toBe(true)
			expect(lease.signal.reason).toBe(reason)
			expect(() => enterOwnerInvocation(owner)).toThrow(reason)
		})
	})

	it('closes and drains owner invocations before generation cleanup', async () => {
		await withCoreInternalTestHost(async (host) => {
			ownerDrainOrder.length = 0
			ownerDrainLease = undefined
			host.add(InvokedPlugin)
			await host.commit()
			host.remove(InvokedPlugin)
			await host.commit()
			expect(ownerDrainOrder).toEqual(['abort', 'cleanup'])
		})
	})
})
