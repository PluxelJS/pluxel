import type { UserConfig } from 'vite-plus/pack'

type InputOptions = Exclude<NonNullable<UserConfig['inputOptions']>, (...args: never[]) => unknown>

export type CompilerInputOptions = Pick<InputOptions, 'resolve'> & {
	transform: NonNullable<InputOptions['transform']>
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
	return {
		...options,
		...(compiler.resolve && { resolve: { ...compiler.resolve, ...options.resolve } }),
		transform: {
			...transform,
			...compiler.transform,
			assumptions: { ...transform?.assumptions, ...compiler.transform.assumptions },
			decorator: { ...transform?.decorator, ...compiler.transform.decorator },
			typescript: { ...transform?.typescript, ...compiler.transform.typescript },
		},
	}
}
