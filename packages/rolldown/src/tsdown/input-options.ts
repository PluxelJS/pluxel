import type { HostRuntime } from '@pluxel/core/plugin-targets'
import type { UserConfig } from 'vite-plus/pack'
import { createPluxelMetaDefine } from '../targets/runtime-meta'
import type { TsconfigDecoratorOptions } from '../typescript/tsconfig'

type InputOptions = Exclude<NonNullable<UserConfig['inputOptions']>, (...args: never[]) => unknown>

export type CompilerInputOptions = Pick<InputOptions, 'resolve'> & {
	transform: NonNullable<InputOptions['transform']>
}

export function createPluginTransformOptions(
	options: { emitDecoratorMetadata?: boolean; runtime?: HostRuntime } = {},
): CompilerInputOptions['transform'] {
	return {
		...(options.runtime ? { define: createPluxelMetaDefine(options.runtime) } : {}),
		assumptions: {
			setPublicClassFields: true,
		},
		decorator: {
			legacy: true,
			emitDecoratorMetadata: options.emitDecoratorMetadata ?? false,
		},
		typescript: {
			removeClassFieldsWithoutInitializer: true,
		},
	}
}

export function isRedundantDecoratorConflictLog(
	level: string,
	log: { code?: string; message?: string },
	tsconfigDecorators: TsconfigDecoratorOptions | undefined,
	finalEmitDecoratorMetadata: boolean,
): boolean {
	if (level !== 'warn' || log.code !== 'CONFIGURATION_FIELD_CONFLICT') return false
	const message = log.message ?? ''
	if (
		tsconfigDecorators?.experimentalDecorators === true &&
		message.includes('`compilerOptions.experimentalDecorators`') &&
		message.includes('`legacy`')
	) {
		return true
	}
	if (
		tsconfigDecorators?.hasEmitDecoratorMetadata === true &&
		finalEmitDecoratorMetadata === tsconfigDecorators.emitDecoratorMetadata &&
		message.includes('`compilerOptions.emitDecoratorMetadata`') &&
		message.includes('`emitDecoratorMetadata`')
	) {
		return true
	}
	return false
}

export function applyCompilerInputOptions(
	user: UserConfig['inputOptions'],
	compiler: CompilerInputOptions,
): UserConfig['inputOptions'] {
	return typeof user === 'function'
		? async (options, format, context) =>
				mergeCompilerInputOptions((await user(options, format, context)) || options, compiler)
		: mergeCompilerInputOptions(user ?? {}, compiler)
}

function mergeCompilerInputOptions(
	options: InputOptions,
	compiler: CompilerInputOptions,
): InputOptions {
	const transform = options.transform
	const compilerResolve = compiler.resolve
	const userResolve = options.resolve
	const mergedConditionNames =
		compilerResolve?.conditionNames && userResolve?.conditionNames
			? [...new Set([...compilerResolve.conditionNames, ...userResolve.conditionNames])]
			: (userResolve?.conditionNames ?? compilerResolve?.conditionNames)
	const compilerDecorator = compiler.transform.decorator
	const userDecorator = transform?.decorator
	const emitDecoratorMetadata =
		userDecorator?.emitDecoratorMetadata ?? compilerDecorator?.emitDecoratorMetadata ?? false
	return {
		...options,
		...(compilerResolve && {
			resolve: {
				...compilerResolve,
				...userResolve,
				...(mergedConditionNames ? { conditionNames: mergedConditionNames } : {}),
			},
		}),
		transform: {
			...compiler.transform,
			...transform,
			...(compiler.transform.define || transform?.define
				? { define: { ...transform?.define, ...compiler.transform.define } }
				: {}),
			assumptions: { ...compiler.transform.assumptions, ...transform?.assumptions },
			decorator: {
				...compilerDecorator,
				...userDecorator,
				// Legacy decorators are a hard Pluxel lowering invariant; other decorator options remain customizable.
				legacy: true,
				emitDecoratorMetadata,
			},
			typescript: { ...compiler.transform.typescript, ...transform?.typescript },
		},
	}
}
