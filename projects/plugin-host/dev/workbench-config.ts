import type { Script } from '@pluxel/agent-sdk/host'
import { ReportStudioPlugin } from '../src/showcase/ReportStudio'

/** Current class selection for browser acceptance; generated descriptors provide schema I/O. */
export default ((sdk) => sdk.plugin(ReportStudioPlugin).config.get()) satisfies Script

/** Restore only the field changed by explicit --save browser acceptance. */
export const restoreOutboundPath = ((sdk, run) => {
	const input = run.input
	if (
		!input ||
		typeof input !== 'object' ||
		!('hadOverride' in input) ||
		typeof input.hadOverride !== 'boolean'
	)
		throw new TypeError('restoreOutboundPath requires { hadOverride, value? }')
	const { patch } = sdk.plugin(ReportStudioPlugin).config
	if (input.hadOverride) {
		if (!('value' in input) || typeof input.value !== 'string')
			throw new TypeError('An existing outboundPath override must be a string')
		return patch({ set: { outboundPath: input.value } })
	}
	return patch({ remove: [['outboundPath']] })
}) satisfies Script
