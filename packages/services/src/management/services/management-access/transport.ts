import { RUNTIME_MANAGEMENT_ACCESS_BASE } from '../../web/paths'

export const MANAGEMENT_ACCESS_OIDC_START_PATH: '/__pluxel/management-access/oidc/start' =
	`${RUNTIME_MANAGEMENT_ACCESS_BASE}/oidc/start` as const
export const MANAGEMENT_ACCESS_OIDC_CALLBACK_PATH: '/__pluxel/management-access/oidc/callback' =
	`${RUNTIME_MANAGEMENT_ACCESS_BASE}/oidc/callback` as const
export const MANAGEMENT_ACCESS_COOKIE_COMMIT_PATH: '/__pluxel/management-access/cookie/commit' =
	`${RUNTIME_MANAGEMENT_ACCESS_BASE}/cookie/commit` as const

export function isManagementAccessHandoffPath(path: string): boolean {
	return (
		path === MANAGEMENT_ACCESS_OIDC_START_PATH ||
		path === MANAGEMENT_ACCESS_OIDC_CALLBACK_PATH ||
		path === MANAGEMENT_ACCESS_COOKIE_COMMIT_PATH
	)
}
