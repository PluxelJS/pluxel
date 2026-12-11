import type { PluginConfigDefinition } from '@pluxel/core/internal'
import type { FormSchema } from 'valibot-form'
import { configPathContains } from './config-paths'

/** Resolve the original configuration declaration for the owning Plugin or Part. */
export function rawInputTarget(
	definition: PluginConfigDefinition | undefined,
	path: readonly string[],
): { schema: FormSchema; path: string[] } | undefined {
	const part = definition?.parts
		.filter((item) => configPathContains(item.path, path))
		.sort((a, b) => b.path.length - a.path.length)[0]
	const schema = part ? part.declaration?.schema : definition?.owner?.schema
	return schema && { schema: schema as FormSchema, path: path.slice(part?.path.length ?? 0) }
}
