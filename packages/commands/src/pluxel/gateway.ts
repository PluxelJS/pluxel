import type { CallContextEntry } from '@pluxel/core'
import { Result } from 'better-result'
import {
	createCommandCatalog,
	type CommandCatalog,
	type CommandCatalogOptions,
} from '../adapters/catalog'
import { projectPublicFailure } from '../adapters/failure'
import { createCommandManifest } from '../adapters/manifest'
import { wireJsonChecks } from '../adapters/rpc-schema'
import {
	CommandConfigError,
	CommandNotFoundError,
	InternalCommandError,
	OutputEncodingError,
	PublicationGoneError,
	type CommandFailure,
} from '../failures'
import { commandApiMembers, type CommandApi } from '../internal/command-api'
import type { CommandGateway, CommandGatewayCallOptions } from '../internal/gateway'
import { assertJsonValue } from '../internal/json'
import { assertCommandPath } from '../internal/path'
import {
	isCommandResult,
	type CommandFailureData,
	type CommandPublicFailure,
} from '../internal/result'
import { abortSignalFailure, isSignalError } from '../internal/signal'
import type { AnyCommandDef } from './definition'
import type { Commands } from './service'

export interface CommandGatewayOptions<
	Catalog extends boolean | CommandCatalogOptions = boolean | CommandCatalogOptions,
> {
	/** Enable the shared static catalog index (search, get, manifest, declarations). @defaultValue false */
	readonly catalog?: Catalog
}

export type HostCommandGateway<
	Api extends CommandApi = CommandApi,
	HasCatalog extends boolean = boolean,
> = CommandGateway<Api, HasCatalog, Commands, CallContextEntry>

/**
 * Compile the static command API once into a transport-agnostic public gateway shared by Cap’n Web,
 * MCP, HTTP and in-process executors.
 */
export function createCommandGateway<Api extends CommandApi>(
	api: Api,
	options?: CommandGatewayOptions<false>,
): Promise<HostCommandGateway<Api, false>>
export function createCommandGateway<Api extends CommandApi>(
	api: Api,
	options: Required<CommandGatewayOptions<true | CommandCatalogOptions>>,
): Promise<HostCommandGateway<Api, true>>
export function createCommandGateway<Api extends CommandApi>(
	api: Api,
	options?: CommandGatewayOptions,
): Promise<HostCommandGateway<Api>>
export async function createCommandGateway<Api extends CommandApi>(
	api: Api,
	options?: CommandGatewayOptions,
): Promise<HostCommandGateway<Api>> {
	const manifest = await createCommandManifest(api)
	const members = new Map<string, AnyCommandDef>()
	for (const { path, command } of api[commandApiMembers]) {
		members.set(path, command as AnyCommandDef)
	}
	if (options !== undefined) {
		if (typeof options !== 'object' || options === null || Array.isArray(options)) {
			throw new CommandConfigError({
				message: 'Expected createCommandGateway options to be an object',
			})
		}
		for (const key of Reflect.ownKeys(options)) {
			if (key !== 'catalog') {
				throw new CommandConfigError({
					message: `Unknown createCommandGateway option ${String(key)}`,
					details: { field: String(key) },
				})
			}
		}
	}
	const catalogOption = options?.catalog
	if (
		catalogOption !== undefined &&
		typeof catalogOption !== 'boolean' &&
		(typeof catalogOption !== 'object' || catalogOption === null || Array.isArray(catalogOption))
	) {
		throw new CommandConfigError({
			message: 'Expected catalog option to be a boolean or CommandCatalogOptions object',
			details: { field: 'catalog' },
		})
	}
	const catalog: CommandCatalog | undefined =
		catalogOption === true
			? createCommandCatalog(manifest)
			: catalogOption && typeof catalogOption === 'object'
				? createCommandCatalog(manifest, catalogOption)
				: undefined

	function reportFault(
		onError: ((error: unknown) => void) | undefined,
		error: unknown,
		failure: CommandFailure = new InternalCommandError({ message: 'Command failed' }),
	): CommandFailureData {
		try {
			onError?.(error)
		} catch {
			// The diagnostic hook cannot change the public failure.
		}
		return projectPublicFailure(failure)
	}

	async function invoke(
		directory: Commands,
		path: string,
		input: unknown,
		call: CommandGatewayCallOptions<CallContextEntry> = {},
	): Promise<Result<unknown, CommandPublicFailure>> {
		const { signal, expectedDigest, context, onError } = call
		if (signal?.aborted) return Result.err(projectPublicFailure(abortSignalFailure(signal)))
		if (expectedDigest !== undefined && expectedDigest !== manifest.digest) {
			return Result.err(
				projectPublicFailure(
					new PublicationGoneError({
						message: 'Command contract digest does not match this deployment',
						expectedDigest: manifest.digest,
					}),
				),
			)
		}
		try {
			assertCommandPath(path)
		} catch {
			return Result.err(
				projectPublicFailure(new CommandNotFoundError({ message: 'Command is unavailable' })),
			)
		}
		const command = members.get(path)
		if (!command) {
			return Result.err(
				projectPublicFailure(new CommandNotFoundError({ message: `Unknown command "${path}"` })),
			)
		}

		// Only the gateway knows the public mount. Never trust a handler's own path field.
		function fail(failure: CommandFailureData) {
			return Result.err({ ...failure, path })
		}

		let result
		try {
			const callOptions = {
				...(signal === undefined ? {} : { signal }),
				...(context === undefined ? {} : { context }),
			}
			result = await directory.execute(command, input as never, callOptions as never)
			if (!isCommandResult(result)) throw new TypeError('Command returned an invalid Result')
		} catch (error) {
			if (isSignalError(signal, error)) {
				return fail(projectPublicFailure(abortSignalFailure(signal!)))
			}
			return fail(reportFault(onError, error))
		}

		if (result.isErr()) {
			try {
				return fail(projectPublicFailure(result.error))
			} catch (cause) {
				return fail(
					reportFault(
						onError,
						cause,
						new OutputEncodingError({
							message: 'Command failure cannot be delivered across the public boundary',
						}),
					),
				)
			}
		}

		try {
			assertJsonValue(result.value, wireJsonChecks)
		} catch (cause) {
			return fail(
				reportFault(
					onError,
					cause,
					new OutputEncodingError({
						message: 'Command output cannot be delivered across the public boundary',
					}),
				),
			)
		}
		return Result.ok(result.value)
	}

	return Object.freeze({
		manifest,
		catalog,
		invoke,
	})
}
