import type { Plugin } from 'vite'

type ViteEnvironment = Parameters<NonNullable<Plugin['applyToEnvironment']>>[0]

export function isBrowserConsumerEnvironment(environment: ViteEnvironment): boolean {
	return environment.name !== 'ssr' && environment.config.consumer !== 'server'
}
