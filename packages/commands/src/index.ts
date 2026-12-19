export { Result, type AnyTaggedError } from 'better-result'
export { resolveText } from './compile'
export { compileCommandInput, defineCommand, snapshotCommandInput } from './define'
export {
	AbortedError,
	ArgumentSyntaxError,
	CommandConfigError,
	CommandNotFoundError,
	CommandRejectedError,
	ContextRequiredError,
	DependencyError,
	ForbiddenError,
	InputValidationError,
	InternalCommandError,
	OutputEncodingError,
	PublicationGoneError,
	TimeoutError,
	type ArgumentSyntaxDetails,
	type ArgumentSyntaxReason,
	type CommandConfigErrorDetails,
	type CommandFailure,
} from './failures'
export type {
	CommandSearchMode,
	CommandTokenizer,
	PrecompiledCommandSearch,
	PrecompiledDocRecord,
} from './internal/search'
export type {
	AnyCommand,
	Command,
	CommandAnnotations,
	CommandContext,
	CommandContextArgs,
	CommandDescriptor,
	CommandEffect,
	CommandJsonValue,
	CommandPresentation,
	DefineCommandConfig,
	CommandInfer,
	CommandObjectSchema,
	CommandSchema,
	CommandValidationIssue,
	CommandWire,
	PublishedCommandAnnotations,
	PublishedCommandDescriptor,
	ReadonlyWire,
	Text,
} from './types'
