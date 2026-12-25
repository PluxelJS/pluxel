import { describe, expect, it } from 'vitest'
import * as v from 'valibot'
import { BasePlugin } from '../../src/plugins/composition/BasePlugin'
import { Plugin } from '../../src/plugins/decorators/PluginDecorator'
import {
	checkPluginDecorator,
	definePluginRef,
	type PluginDefinitionLoweringPayload,
} from '../../src/plugins/runtime/definition'
import { consumePluginDefinitionCandidate } from '../../src/internal'
import { createCoreInternalTestHost } from '../../src/internal-test'
import {
	__setPluginConfig,
	__setPluginDefinition,
	__setPluginPartConfig,
	__setPluginPartOptional,
	__setPluginPartRequires,
	__setPluginParts,
	PLUGIN_LOWERING_ABI_VERSION,
	PluginLoweringError,
} from '../../src/toolchain'

const objectSchema = v.object({})

function address(exportName: string) {
	return {
		entry: { kind: 'source-entry' as const, sourceSpace: 'app', path: 'plugin.ts' },
		exportName,
	}
}

function captureLoweringError(action: () => unknown): PluginLoweringError {
	try {
		action()
	} catch (error) {
		if (error instanceof PluginLoweringError) return error
		throw error
	}
	throw new Error('Expected PluginLoweringError')
}

describe('Plugin lowering ABI v4', () => {
	it('ingests one immutable candidate with forkability and a definition-local Part tree', () => {
		abstract class CacheToken extends BasePlugin {}
		class CachePart {
			declare static readonly $spec: typeof objectSchema
		}
		class CachePlugin extends CacheToken {
			static readonly forkable = true
			declare static readonly $spec: {
				readonly config: typeof objectSchema
				readonly parts: { readonly cache: typeof CachePart; readonly cacheAgain: typeof CachePart }
			}
		}
		Plugin({ provides: CacheToken, displayName: 'Cache' })(CachePlugin)

		__setPluginDefinition(CacheToken, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'abstract',
			definition: address('CacheToken'),
		})
		__setPluginDefinition(CachePlugin, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: address('CachePlugin'),
			constructorRequires: [address('SharedRequired')],
			optional: [address('SharedRequired'), address('DirectOptional')],
			attachments: [address('SharedRequired')],
			provides: address('CacheToken'),
			forkable: true,
		})
		__setPluginParts(CachePlugin, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			occurrences: [
				{ fieldName: 'cache', Part: CachePart },
				{ fieldName: 'cacheAgain', Part: CachePart },
			],
		})
		__setPluginPartConfig(CachePart, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			fieldName: 'config',
			schema: objectSchema,
		})
		__setPluginPartOptional(CachePart, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			optional: [address('PartRequired'), address('PartOptional')],
			attachments: [address('PartOptional'), address('DirectOptional')],
		})
		__setPluginPartRequires(CachePart, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			requires: [address('SharedRequired'), address('PartRequired')],
		})
		__setPluginConfig(CachePlugin, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			fieldName: 'config',
			schema: objectSchema,
		})

		expect(checkPluginDecorator(CachePlugin)).toBe(true)
		const candidate = consumePluginDefinitionCandidate(CachePlugin)

		expect(candidate.implementation).toBe(CachePlugin)
		expect(candidate.declaration).toMatchObject({
			displayName: 'Cache',
			forkable: true,
			provides: address('CacheToken'),
		})
		expect(candidate.declaration.attachments.map((item) => item.exportName)).toEqual([
			'SharedRequired',
			'PartOptional',
			'DirectOptional',
		])
		expect(candidate.declaration.optional.map((item) => item.exportName)).toEqual([
			'DirectOptional',
			'PartOptional',
		])
		expect(candidate.declaration.constructorRequires.map((item) => item.exportName)).toEqual([
			'SharedRequired',
		])
		expect(candidate.declaration.requires.map((item) => item.exportName)).toEqual([
			'SharedRequired',
			'PartRequired',
		])
		expect(
			candidate.declaration.dependencyRequests.map((request) => ({
				definition: request.definition.exportName,
				mode: request.mode,
				partPath: request.partPath,
			})),
		).toEqual([
			{ definition: 'SharedRequired', mode: 'required', partPath: [] },
			{ definition: 'SharedRequired', mode: 'optional', partPath: [] },
			{ definition: 'DirectOptional', mode: 'optional', partPath: [] },
			{ definition: 'SharedRequired', mode: 'required', partPath: ['cache'] },
			{ definition: 'PartRequired', mode: 'required', partPath: ['cache'] },
			{ definition: 'PartRequired', mode: 'optional', partPath: ['cache'] },
			{ definition: 'PartOptional', mode: 'optional', partPath: ['cache'] },
			{ definition: 'SharedRequired', mode: 'required', partPath: ['cacheAgain'] },
			{ definition: 'PartRequired', mode: 'required', partPath: ['cacheAgain'] },
			{ definition: 'PartRequired', mode: 'optional', partPath: ['cacheAgain'] },
			{ definition: 'PartOptional', mode: 'optional', partPath: ['cacheAgain'] },
		])
		expect(candidate.declaration.parts[0]).toMatchObject({
			fieldName: 'cache',
			Part: CachePart,
			config: { fieldName: 'config' },
			requires: [address('SharedRequired'), address('PartRequired')],
		})
		expect(candidate.declaration.parts[1]).toMatchObject({
			fieldName: 'cacheAgain',
			Part: CachePart,
		})
		expect(Object.isFrozen(candidate)).toBe(true)
		expect(Object.isFrozen(candidate.declaration)).toBe(true)
		expect(Object.isFrozen(candidate.declaration.parts)).toBe(true)
		expect(Object.isFrozen(candidate.declaration.parts[0])).toBe(true)
		expect(CacheToken.definitionAddress()).toEqual(address('CacheToken'))
		expect(CachePlugin.nodeAddress()).toMatchObject({ variant: 'default' })
		expect(checkPluginDecorator(CachePlugin)).toBe(true)

		expect(consumePluginDefinitionCandidate(CachePlugin)).toBe(candidate)
		expect(
			captureLoweringError(() =>
				__setPluginConfig(CachePlugin, {
					abiVersion: PLUGIN_LOWERING_ABI_VERSION,
					fieldName: 'late',
					schema: objectSchema,
				}),
			).code,
		).toBe('plugin_declaration_invalid')
	})

	it('exposes stable unsupported, missing, and invalid codes', () => {
		class Unsupported extends BasePlugin {}
		expect(
			captureLoweringError(() =>
				__setPluginDefinition(Unsupported, {
					abiVersion: 2,
					kind: 'plugin',
					definition: address('Unsupported'),
				} as unknown as PluginDefinitionLoweringPayload),
			).code,
		).toBe('plugin_lowering_abi_unsupported')

		class Missing extends BasePlugin {}
		expect(captureLoweringError(() => consumePluginDefinitionCandidate(Missing)).code).toBe(
			'plugin_declaration_missing',
		)
		expect(captureLoweringError(() => definePluginRef<Missing>()).code).toBe(
			'plugin_declaration_missing',
		)

		class Invalid extends BasePlugin {}
		expect(
			captureLoweringError(() =>
				__setPluginDefinition(Invalid, {
					abiVersion: PLUGIN_LOWERING_ABI_VERSION,
					kind: 'plugin',
					definition: address('Invalid'),
					unknown: true,
				} as unknown as PluginDefinitionLoweringPayload),
			).code,
		).toBe('plugin_declaration_invalid')
	})

	it('rejects duplicate required definitions at the lowering ABI boundary', () => {
		class DuplicateRequirements extends BasePlugin {}
		const requirement = address('Requirement')
		const error = captureLoweringError(() =>
			__setPluginDefinition(DuplicateRequirements, {
				abiVersion: PLUGIN_LOWERING_ABI_VERSION,
				kind: 'plugin',
				definition: address('DuplicateRequirements'),
				constructorRequires: [requirement, requirement],
			}),
		)

		expect(error.code).toBe('plugin_declaration_invalid')
		expect(error.message).toContain('duplicate definition at index 1')
	})

	it('seals reusable Part facts without a process-wide revision or clone path', () => {
		class SharedPart {
			declare static readonly $spec: typeof objectSchema
		}
		class FirstPlugin extends BasePlugin {
			declare static readonly $spec: { readonly parts: { readonly shared: typeof SharedPart } }
		}
		class SecondPlugin extends BasePlugin {
			declare static readonly $spec: { readonly parts: { readonly shared: typeof SharedPart } }
		}
		Plugin()(FirstPlugin)
		Plugin()(SecondPlugin)
		for (const [PluginClass, exportName] of [
			[FirstPlugin, 'FirstPlugin'],
			[SecondPlugin, 'SecondPlugin'],
		] as const) {
			__setPluginDefinition(PluginClass, {
				abiVersion: PLUGIN_LOWERING_ABI_VERSION,
				kind: 'plugin',
				definition: address(exportName),
			})
			__setPluginParts(PluginClass, {
				abiVersion: PLUGIN_LOWERING_ABI_VERSION,
				occurrences: [{ fieldName: 'shared', Part: SharedPart }],
			})
		}
		__setPluginPartConfig(SharedPart, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			fieldName: 'config',
			schema: objectSchema,
		})

		const first = consumePluginDefinitionCandidate(FirstPlugin)
		const second = consumePluginDefinitionCandidate(SecondPlugin)

		expect(first.declaration.parts[0]?.config).toBe(second.declaration.parts[0]?.config)
		expect(
			captureLoweringError(() =>
				__setPluginPartOptional(SharedPart, {
					abiVersion: PLUGIN_LOWERING_ABI_VERSION,
					optional: [],
				}),
			).code,
		).toBe('plugin_declaration_invalid')
	})

	it('rejects invalid runtime forkability and own runtime $spec properties on plugins, parts, and abstract classes', () => {
		expect(() => Plugin({ forkable: true } as never)).toThrow('unknown field forkable')
		class BadForkFlag extends BasePlugin {}
		expect(
			captureLoweringError(() =>
				__setPluginDefinition(BadForkFlag, {
					abiVersion: PLUGIN_LOWERING_ABI_VERSION,
					kind: 'plugin',
					definition: address('BadForkFlag'),
					forkable: false as never,
				}),
			).code,
		).toBe('plugin_declaration_invalid')

		class MissingForkable extends BasePlugin {}
		Plugin()(MissingForkable)
		__setPluginDefinition(MissingForkable, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: address('MissingForkable'),
			forkable: true,
		})
		const missingForkableErr = captureLoweringError(() =>
			consumePluginDefinitionCandidate(MissingForkable),
		)
		expect(missingForkableErr.code).toBe('plugin_declaration_invalid')
		expect(missingForkableErr.message).toContain('disagrees with lowered forkable declaration')

		class UnexpectedForkable extends BasePlugin {
			static readonly forkable = true
		}
		Plugin()(UnexpectedForkable)
		__setPluginDefinition(UnexpectedForkable, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: address('UnexpectedForkable'),
		})
		const unexpectedForkableErr = captureLoweringError(() =>
			consumePluginDefinitionCandidate(UnexpectedForkable),
		)
		expect(unexpectedForkableErr.code).toBe('plugin_declaration_invalid')
		expect(unexpectedForkableErr.message).toContain('disagrees with lowered forkable declaration')

		class FalseForkableProp extends BasePlugin {
			static readonly forkable = false as unknown as true
		}
		Plugin()(FalseForkableProp)
		__setPluginDefinition(FalseForkableProp, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: address('FalseForkableProp'),
		})
		const falseForkableErr = captureLoweringError(() =>
			consumePluginDefinitionCandidate(FalseForkableProp),
		)
		expect(falseForkableErr.code).toBe('plugin_declaration_invalid')
		expect(falseForkableErr.message).toContain('must be the boolean literal true')

		class RuntimeSpecPlugin extends BasePlugin {
			static readonly $spec = objectSchema
		}
		Plugin()(RuntimeSpecPlugin)
		__setPluginDefinition(RuntimeSpecPlugin, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: address('RuntimeSpecPlugin'),
		})
		const runtimeSpecErr = captureLoweringError(() =>
			consumePluginDefinitionCandidate(RuntimeSpecPlugin),
		)
		expect(runtimeSpecErr.code).toBe('plugin_declaration_invalid')
		expect(runtimeSpecErr.message).toContain('must be type-only')

		class RuntimeSpecPart {
			static readonly $spec = objectSchema
		}
		class OwnerWithRuntimeSpecPart extends BasePlugin {}
		Plugin()(OwnerWithRuntimeSpecPart)
		__setPluginDefinition(OwnerWithRuntimeSpecPart, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: address('OwnerWithRuntimeSpecPart'),
		})
		__setPluginParts(OwnerWithRuntimeSpecPart, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			occurrences: [{ fieldName: 'badPart', Part: RuntimeSpecPart as never }],
		})
		const partSpecErr = captureLoweringError(() =>
			consumePluginDefinitionCandidate(OwnerWithRuntimeSpecPart),
		)
		expect(partSpecErr.code).toBe('plugin_declaration_invalid')
		expect(partSpecErr.message).toContain('PluginPart RuntimeSpecPart.$spec must be type-only')

		class ForkablePart {
			static readonly forkable = true
		}
		class OwnerWithForkablePart extends BasePlugin {}
		Plugin()(OwnerWithForkablePart)
		__setPluginDefinition(OwnerWithForkablePart, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: address('OwnerWithForkablePart'),
		})
		__setPluginParts(OwnerWithForkablePart, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			occurrences: [{ fieldName: 'badPart', Part: ForkablePart as never }],
		})
		const partForkableErr = captureLoweringError(() =>
			consumePluginDefinitionCandidate(OwnerWithForkablePart),
		)
		expect(partForkableErr.code).toBe('plugin_declaration_invalid')
		expect(partForkableErr.message).toContain(
			'PluginPart ForkablePart cannot declare static forkable',
		)

		abstract class AbstractWithForkable extends BasePlugin {
			static readonly forkable = true
		}
		const abstractForkableErr = captureLoweringError(() =>
			__setPluginDefinition(AbstractWithForkable, {
				abiVersion: PLUGIN_LOWERING_ABI_VERSION,
				kind: 'abstract',
				definition: address('AbstractWithForkable'),
			}),
		)
		expect(abstractForkableErr.code).toBe('plugin_declaration_invalid')
		expect(abstractForkableErr.message).toContain(
			'Abstract Plugin declaration cannot declare static forkable',
		)

		abstract class AbstractWithRuntimeSpec extends BasePlugin {
			static readonly $spec = objectSchema
		}
		const abstractSpecErr = captureLoweringError(() =>
			__setPluginDefinition(AbstractWithRuntimeSpec, {
				abiVersion: PLUGIN_LOWERING_ABI_VERSION,
				kind: 'abstract',
				definition: address('AbstractWithRuntimeSpec'),
			}),
		)
		expect(abstractSpecErr.code).toBe('plugin_declaration_invalid')
		expect(abstractSpecErr.message).toContain(
			'Abstract Plugin declaration cannot assign runtime static $spec',
		)
	})

	it('rejects non-Valibot Standard Schema declarations for Plugin and PluginPart configs', () => {
		const foreignSchema = {
			'~standard': {
				version: 1 as const,
				vendor: 'foreign',
				validate: (value: unknown) => ({ value: value ?? {} }),
			},
		}
		class ForeignConfigPlugin extends BasePlugin {}
		const pluginErr = captureLoweringError(() =>
			__setPluginConfig(ForeignConfigPlugin, {
				abiVersion: PLUGIN_LOWERING_ABI_VERSION,
				fieldName: 'config',
				schema: foreignSchema,
			}),
		)
		expect(pluginErr.code).toBe('plugin_declaration_invalid')
		expect(pluginErr.message).toContain('Plugin config must be a Valibot schema')

		class ForeignConfigPart {}
		const partErr = captureLoweringError(() =>
			__setPluginPartConfig(ForeignConfigPart, {
				abiVersion: PLUGIN_LOWERING_ABI_VERSION,
				fieldName: 'config',
				schema: foreignSchema,
			}),
		)
		expect(partErr.code).toBe('plugin_declaration_invalid')
		expect(partErr.message).toContain('PluginPart config must be a Valibot schema')
	})

	it('reuses one lowered candidate identity across independent hosts and node variants', async () => {
		class CrossHostPlugin extends BasePlugin {
			static readonly forkable = true
		}
		Plugin()(CrossHostPlugin)
		__setPluginDefinition(CrossHostPlugin, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			kind: 'plugin',
			definition: address('CrossHostPlugin'),
			forkable: true,
		})
		const candidate = consumePluginDefinitionCandidate(CrossHostPlugin)
		const first = createCoreInternalTestHost()
		const second = createCoreInternalTestHost()
		try {
			const fork = first.fork(CrossHostPlugin, 'isolated')
			first.add(CrossHostPlugin)
			second.add(CrossHostPlugin)
			await Promise.all([first.commit(), second.commit()])

			expect(consumePluginDefinitionCandidate(CrossHostPlugin)).toBe(candidate)
			expect(first.require(CrossHostPlugin).constructor).toBe(CrossHostPlugin)
			expect(first.require(fork).constructor).toBe(CrossHostPlugin)
			expect(second.require(CrossHostPlugin).constructor).toBe(CrossHostPlugin)
		} finally {
			await Promise.all([first.dispose(), second.dispose()])
		}
	})
})
