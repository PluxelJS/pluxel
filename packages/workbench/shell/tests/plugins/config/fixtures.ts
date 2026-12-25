import type { ConfigResultOk } from '@pluxel/services/management/client'

type ConfigSnapshotBaseOverrides = Partial<Omit<ConfigResultOk, 'application' | 'applyFailure'>>

type ConfigSnapshotOverrides = ConfigSnapshotBaseOverrides &
	(
		| { application?: 'applied' | 'deferred'; applyFailure?: undefined }
		| {
				application: 'saved-not-applied'
				applyFailure: NonNullable<
					Extract<ConfigResultOk, { application: 'saved-not-applied' }>['applyFailure']
				>
		  }
	)

export function configSnapshot(
	input: Readonly<Record<string, unknown>> | null,
	overrides: ConfigSnapshotOverrides = {},
): ConfigResultOk {
	const base = {
		ok: true as const,
		readonly: false,
		mode: 'declared-first' as const,
		managedInput: input,
		effectiveInput: input ?? {},
		config: input ?? {},
		sources: [],
		shadowedPaths: [],
		secrets: [],
		managedRevision: 'config:initial',
		desiredRevision: 1,
		appliedRevision: 1,
		persistence: { status: 'unchanged' as const },
	}
	if (overrides.application === 'saved-not-applied') {
		return {
			...base,
			...overrides,
			application: 'saved-not-applied',
			applyFailure: overrides.applyFailure,
		}
	}
	return {
		...base,
		...overrides,
		application: overrides.application ?? 'applied',
		applyFailure: undefined,
	}
}

export function savedConfig(
	input: Readonly<Record<string, unknown>>,
	overrides: ConfigSnapshotOverrides = {},
): ConfigResultOk {
	return configSnapshot(input, {
		managedRevision: 'config:saved',
		persistence: { status: 'confirmed', retention: 'declared-durable' },
		...overrides,
	})
}
