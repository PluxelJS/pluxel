export {
	InputBindingError,
	fromEnv,
	fromFile,
	fromSecret,
	inputRef,
	inputRefKind,
	type ConfigDeclarationInput,
	type EnvInputFormat,
	type EnvValueRef,
	type FileInputFormat,
	type FileStructuredOptions,
	type FileTextOptions,
	type FileValueRef,
	type HostConfigDeclaration,
	type InputValueRef,
	type SecretValueRef,
} from './input-refs'

export {
	plugin,
	type HostPluginDeclaration,
	type HostPluginNodeOptionsFor,
	type PortablePluginNodeOptionsFor,
} from './node-declarations'
