import { assertCoreConfigObject } from '../../context/core-config-object'
import type { EventsServiceConfig } from './EventsService'

const eventFields = new Set(['captureRejections', 'errorPolicy'])

export function assertEventsConfig(config: EventsServiceConfig): void {
	assertCoreConfigObject(config, '[core.events] options', eventFields)
	const { errorPolicy, captureRejections } = config
	if (errorPolicy !== undefined && !['silent', 'log', 'throw'].includes(errorPolicy))
		throw new TypeError('[core.events] errorPolicy must be silent, log or throw')
	if (
		captureRejections !== undefined &&
		!['none', 'native-async', 'all'].includes(captureRejections)
	)
		throw new TypeError('[core.events] captureRejections must be none, native-async or all')
}
