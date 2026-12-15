import type { Context, PluginConfigChange, PluginNodeAddress } from '@pluxel/core'
import {
	type HostOperationOptions,
	lookupPluginConfig,
	pluginConfigGet as getConfig,
	pluginConfigValidate as validateConfig,
	pluginConfigPatch as patchConfig,
	pluginConfigApply as applyConfig,
	pluginConfigReset as resetConfig,
	projectPluginConfigResult,
} from '@pluxel/host/internal'

import { type ConfigPresentationResult, type ConfigResult } from '../../web/protocol'
import { compileConfigPresentationPlan } from '../presenters/configPresentation'

export async function pluginConfigGet(
	ctx: Context,
	owner: PluginNodeAddress,
	options?: HostOperationOptions,
): Promise<ConfigResult> {
	return projectPluginConfigResult(ctx, await getConfig(ctx, owner, options))
}
export async function pluginConfigApply(
	ctx: Context,
	owner: PluginNodeAddress,
	expectedDesiredRevision: number,
	options?: HostOperationOptions,
): Promise<ConfigResult> {
	return projectPluginConfigResult(
		ctx,
		await applyConfig(ctx, owner, expectedDesiredRevision, options),
	)
}
export async function pluginConfigValidate(
	ctx: Context,
	owner: PluginNodeAddress,
	patch: PluginConfigChange,
	options?: HostOperationOptions,
): Promise<ConfigResult> {
	return projectPluginConfigResult(ctx, await validateConfig(ctx, owner, patch, options))
}
export async function pluginConfigPatch(
	ctx: Context,
	owner: PluginNodeAddress,
	patch: PluginConfigChange,
	options?: HostOperationOptions,
): Promise<ConfigResult> {
	return projectPluginConfigResult(ctx, await patchConfig(ctx, owner, patch, options))
}
export async function pluginConfigReset(
	ctx: Context,
	owner: PluginNodeAddress,
	paths?: readonly (readonly string[])[],
	options?: HostOperationOptions,
): Promise<ConfigResult> {
	return projectPluginConfigResult(ctx, await resetConfig(ctx, owner, paths, options))
}

export async function pluginConfigPresentation(
	ctx: Context,
	owner: PluginNodeAddress,
	options?: HostOperationOptions & { readonly locale?: string },
): Promise<ConfigPresentationResult> {
	const lookup = await lookupPluginConfig(ctx, owner, options)
	if (lookup.ok === false) {
		return {
			ok: false,
			code: lookup.code === 'config_not_found' ? 'presentation_not_found' : lookup.code,
			message: lookup.message,
		}
	}
	const config = lookup.config
	return {
		ok: true,
		plan: compileConfigPresentationPlan(
			[
				...(config.owner
					? [{ path: [], fieldName: config.owner.fieldName, schema: config.owner.schema }]
					: []),
				...config.parts.flatMap(({ path, declaration }) =>
					declaration
						? [{ path, fieldName: declaration.fieldName, schema: declaration.schema }]
						: [],
				),
			],
			options?.locale ? { locale: options.locale } : undefined,
		),
	}
}
