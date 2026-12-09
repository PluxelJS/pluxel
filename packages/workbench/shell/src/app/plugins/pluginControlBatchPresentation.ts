import { baseLocale, type Locale } from '#i18n'
import { m } from '#i18n/messages'
import type { PluginNodeAddress } from '@pluxel/core'
import type { PluginControlBatchResult } from '@pluxel/services/management/client'

type FailedBatch = Extract<PluginControlBatchResult, { ok: false }>
type Operation = 'auto-start' | 'lifecycle'

function batchFailureTitle(
	operation: Operation,
	status: FailedBatch['status'],
	locale: Locale,
): string {
	const opts = { locale }
	if (operation === 'auto-start') {
		switch (status) {
			case 'unknown':
				return m['plugin.batch.autoStartUnknown']({}, opts)
			case 'applied-with-issues':
				return m['plugin.batch.autoStartIssues']({}, opts)
			case 'partially-applied':
				return m['plugin.batch.autoStartPartial']({}, opts)
			case 'rejected':
				return m['plugin.batch.autoStartRejected']({}, opts)
		}
	}
	switch (status) {
		case 'unknown':
			return m['plugin.batch.lifecycleUnknown']({}, opts)
		case 'applied-with-issues':
			return m['plugin.batch.lifecycleIssues']({}, opts)
		case 'partially-applied':
			return m['plugin.batch.lifecyclePartial']({}, opts)
		case 'rejected':
			return m['plugin.batch.lifecycleRejected']({}, opts)
	}
}

/** Present the validated batch decision; retain its complete receipt for diagnosis. */
export function describePluginControlBatchFailure(
	operation: Operation,
	batch: FailedBatch,
	labelFor: (address: PluginNodeAddress) => string,
	locale: Locale = baseLocale,
) {
	const sep = locale === 'en' ? ': ' : '：'
	const message =
		'code' in batch
			? batch.error
			: batch.results
					.filter((result) => result.ok === false)
					.map((result) => {
						const applied =
							result.code === 'lifecycle_failed' && operation === 'auto-start'
								? m['plugin.policyApplied']({}, { locale })
								: ''
						return `${labelFor(result.address)}${sep}${applied}${result.error}`
					})
					.join('\n')
	return {
		title: batchFailureTitle(operation, batch.status, locale),
		message,
		color: batch.status === 'unknown' ? 'yellow' : 'red',
		autoClose: false as const,
		diagnosticText: JSON.stringify(batch, null, 2),
	}
}
