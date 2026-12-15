export { hostViteSingletons, type HostViteSingletonsOptions } from './singletons.ts'
export { hostVite, type HostViteOptions } from './host-vite.ts'
export { closeHostViteSession } from './internal/host-session'
export type { HostViteProfile } from './profile'
export type { HostViteBatch, HostViteChange } from './driver'

export type {
	HostVitePluginApi,
	HostViteCatalog,
	HostViteAttachment,
	HostViteCandidate,
	HostViteSemantics,
	HostViteContentCompilation,
	HostViteProducerCompilation,
	HostViteTranslationProject,
} from './attachments'
