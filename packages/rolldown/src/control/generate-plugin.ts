import { formatPluginDefinitionReference, pluginDefinitionIndexKey } from '@pluxel/core'
import * as contracts from './manifest'
import { generateControl } from './generate'
import { inspectPluginSource } from '../compiler/semantics'
import { extractConfigDeclarationFacts } from '../compiler/config-schema'

/** Add Plugin source analysis to the shared control material generator. */
export function generatePluginControl(
	options: Omit<Parameters<typeof generateControl>[0], 'pluginAnalysis' | 'contracts'>,
) {
	return generateControl({
		...options,
		contracts: { ...contracts, formatPluginDefinitionReference, pluginDefinitionIndexKey },
		pluginAnalysis: [{ inspectPluginSource }, { extractConfigDeclarationFacts }],
	})
}
