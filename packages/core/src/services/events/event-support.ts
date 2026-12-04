import type { Context } from '../../context/Context'
import { observeSubscriptionEnd, type EventureOptions, type Unsubscribe } from 'eventure'
import type { EventsServiceConfig } from './EventsService'

export function deferEventCleanup(owner: Context, cleanup: Unsubscribe): void {
	try {
		const registration = owner.effects.defer(cleanup)
		observeSubscriptionEnd(cleanup, () => registration.cancel())
	} catch (error) {
		try {
			cleanup()
		} catch {
			// Preserve the ownership failure; cleanup is best-effort registration rollback.
		}
		throw error
	}
}

export function ownEventWaiter<T extends Promise<unknown> & { cancel(): void }>(
	owner: Context,
	pending: T,
): T {
	try {
		deferEventCleanup(owner, pending.cancel)
	} catch (error) {
		// The caller receives the ownership failure and never receives the cancelled waiter.
		void pending.catch(() => {})
		throw error
	}
	return pending
}

export function withEventLogger(ctx: Context, config?: EventsServiceConfig): EventureOptions {
	const logger = ctx.logger.with({ service: 'eventure' })
	return {
		...config,
		logger: {
			warn: (message) => logger.warn(message),
			error: (error) => logger.error('Event listener failed', { error }),
		},
	}
}
