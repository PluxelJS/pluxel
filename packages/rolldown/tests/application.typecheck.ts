import { pluxelApplication, pluginPackage, type PluxelApplicationOptions } from '@pluxel/rolldown'

pluxelApplication({ delivery: 'modules', variant: 'headless' })
pluginPackage({ lint: { logging: false } })
const options = {
	residualDependencies: { packages: ['native-driver'] },
} satisfies PluxelApplicationOptions
pluxelApplication(options)

// @ts-expect-error The application selects its Pg driver through its service imports.
pluxelApplication({ managedDatabaseDrivers: [] })

const moduleResiduals = { delivery: 'modules', residualDependencies: ['native-driver'] } as const
// @ts-expect-error Modules keep external packages, without frozen residual copying.
pluxelApplication(moduleResiduals)
// @ts-expect-error Transport startup belongs to the application launch callback.
pluxelApplication({ launcher: 'node' })
// @ts-expect-error Framework facades were removed; shared identity is runtime admission.
pluxelApplication({ sourceFrameworks: true })
// @ts-expect-error Correctness rules cannot be configured.
pluginPackage({ lint: { correctness: false } })
