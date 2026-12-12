import { immutableConfigRecord } from '@pluxel/core/internal/config-values'
import { loadDeploymentYaml, dumpDeploymentYaml, isDeploymentMapping } from './deployment-yaml'

/** Read a single configuration mapping with the same scalar and collection tags as pluxel.yaml. */
export function parseConfigYaml(text: string): Readonly<Record<string, unknown>> {
	const value = loadDeploymentYaml(text)
	if (!isDeploymentMapping(value)) throw new TypeError('Plugin config must be a YAML mapping')
	return immutableConfigRecord(value)
}

/** Render the saved input for an editor using the deployment document's canonical tags. */
export async function stringifyConfigYaml(
	value: Readonly<Record<string, unknown>>,
): Promise<string> {
	return dumpDeploymentYaml(immutableConfigRecord(value))
}
