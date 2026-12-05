import type { Context } from '../../context/Context'
import {
	observeSubscriptionEnd,
	type EventDescriptor,
	type EventureOptions,
	type EvtChannelScope,
	type Unsubscribe,
} from 'eventure'
import { assertEventsConfig } from './options'
import type { EventsServiceConfig } from './EventsService'

export function ownEventSubscription(owner: Context, cleanup: Unsubscribe): Unsubscribe {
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
	return cleanup
}

type EventScope<D extends EventDescriptor, P> = Pick<EvtChannelScope<D>, 'on' | 'once' | 'many'> & {
	when(predicate: Parameters<EvtChannelScope<D>['when']>[0]): EventScope<D, P>
	at(position: P): EventScope<D, P>
}

/** Each registration belongs to the Context that produced the scope, including derived scopes. */
export function ownEventScope<D extends EventDescriptor, P>(
	owner: Context,
	scope: EventScope<D, P>,
): EventScope<D, P> {
	const owned: EventScope<D, P> = {
		on: (listener, options) => ownEventSubscription(owner, scope.on(listener, options)),
		once: (listener, options) => ownEventSubscription(owner, scope.once(listener, options)),
		many: (times, listener, options) =>
			ownEventSubscription(owner, scope.many(times, listener, options)),
		when: (predicate) => ownEventScope<D, P>(owner, scope.when(predicate)),
		at: (position) => ownEventScope<D, P>(owner, scope.at(position)),
	}
	return Object.freeze(owned)
}

export function ownEventWaiter<T extends Promise<unknown> & { cancel: Unsubscribe }>(
	owner: Context,
	pending: T,
): T {
	try {
		ownEventSubscription(owner, pending.cancel)
	} catch (error) {
		// The caller receives the ownership failure and never receives the cancelled waiter.
		void pending.catch(() => {})
		throw error
	}
	return pending
}

export function withEventLogger(ctx: Context, config?: EventsServiceConfig): EventureOptions {
	if (config !== undefined) assertEventsConfig(config)
	const logger = ctx.logger.with({ service: 'eventure' })
	return {
		...config,
		logger: {
			warn: (message) => logger.warn(message),
			error: (error) => logger.error('Event listener failed', { error }),
		},
	}
}
