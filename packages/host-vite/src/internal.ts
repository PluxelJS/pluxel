/** Framework integration only; not a plugin-author API. */
export { closeHostViteSession } from './internal/host-session'
export { installPluxelViteUrlPrinter, type PluxelViteUrlPrinterOptions } from './internal/vite-urls'

export { HOST_VITE_ENVIRONMENT, registerHostSingleton } from './environment'
export type {
	HostViteSemantics,
	HostViteContentCompilation,
	HostViteProducerCompilation,
	HostViteTranslationProject,
} from './attachments'
