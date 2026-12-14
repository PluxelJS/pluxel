import { pluxelApplication, pluginPackage, type PluxelApplicationOptions } from '@pluxel/rolldown'

pluxelApplication({ delivery: 'modules', variant: 'headless' })
pluginPackage({ lint: { logging: false } })
const options = {
	delivery: 'standalone',
	residualDependencies: { packages: ['native-driver'] },
} satisfies PluxelApplicationOptions
pluxelApplication(options)

// @ts-expect-error delivery must be selected explicitly.
pluxelApplication({ variant: 'headless' })

// @ts-expect-error The application selects its Pg driver through its service imports.
pluxelApplication({ delivery: 'standalone', managedDatabaseDrivers: [] })

const moduleResiduals = { delivery: 'modules', residualDependencies: ['native-driver'] } as const
// @ts-expect-error Modules keep external packages, without frozen residual copying.
pluxelApplication(moduleResiduals)
// @ts-expect-error Transport startup belongs to the application launch callback.
pluxelApplication({ delivery: 'standalone', launcher: 'node' })
// @ts-expect-error Framework facades were removed; shared identity is runtime admission.
pluxelApplication({ delivery: 'standalone', sourceFrameworks: true })
// @ts-expect-error Correctness rules cannot be configured.
pluginPackage({ lint: { correctness: false } })
