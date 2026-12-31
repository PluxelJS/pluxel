import { expectTypeOf } from 'vitest'
import {
	findPluginSources,
	inspectPlugin,
	listWorkspacePackages,
	resolveImports,
	type InspectionSection,
	type InspectionSectionData,
	type ResolvedImportResult,
	type WorkspacePackageSummary,
} from '@pluxel/agent-sdk'

const context = { root: '/workspace' }
const reference = 'package:@fixture/mail::MailPlugin'
type ConfigSection = InspectionSection<InspectionSectionData['config']>
type PartsSection = InspectionSection<InspectionSectionData['parts']>

const [plugin] = await findPluginSources(['@fixture/mail'], context)
if (plugin) {
	const report = await inspectPlugin(plugin, { include: ['config'] })
	expectTypeOf(report.data.sections.config).toEqualTypeOf<ConfigSection>()
	const summary = await inspectPlugin(plugin)
	expectTypeOf<keyof typeof summary.data.sections>().toEqualTypeOf<never>()
}

const literal = await inspectPlugin(reference, { ...context, include: ['config'] })
expectTypeOf(literal.data.sections.config).toEqualTypeOf<ConfigSection>()
expectTypeOf<keyof typeof literal.data.sections>().toEqualTypeOf<'config'>()

const include: ('config' | 'parts')[] = ['config']
const dynamic = await inspectPlugin(reference, { ...context, include })
expectTypeOf(dynamic.data.sections.config).toEqualTypeOf<ConfigSection | undefined>()
expectTypeOf(dynamic.data.sections.parts).toEqualTypeOf<PartsSection | undefined>()

const optionalOptions: { include?: readonly ['config'] } = {}
const optional = await inspectPlugin(reference, { ...context, ...optionalOptions })
expectTypeOf(optional.data.sections.config).toEqualTypeOf<ConfigSection | undefined>()

const omitted = await inspectPlugin(reference, context)
expectTypeOf<keyof typeof omitted.data.sections>().toEqualTypeOf<never>()

const application = { root: 'host', entry: 'a.ts' }
const inputs = await inspectPlugin(reference, { ...context, application, include: ['inputs'] })
expectTypeOf<keyof typeof inputs.data.sections>().toEqualTypeOf<'inputs'>()
expectTypeOf(inputs.data.sections.inputs).toEqualTypeOf<
	InspectionSection<InspectionSectionData['inputs']>
>()
const applicationIncludes: ('inputs' | 'config')[] = ['inputs']
const dynamicInputs = await inspectPlugin(reference, {
	...context,
	application,
	include: applicationIncludes,
})
expectTypeOf(dynamicInputs.data.sections.inputs).toEqualTypeOf<
	InspectionSection<InspectionSectionData['inputs']> | undefined
>()

const resolved = await resolveImports(['@fixture/mail#MailPlugin'], {
	...context,
	includeExports: true,
})
expectTypeOf(resolved).toEqualTypeOf<readonly ResolvedImportResult[]>()

const workspacePackages = await listWorkspacePackages({ ...context, pluginsOnly: true })
expectTypeOf(workspacePackages).toEqualTypeOf<readonly WorkspacePackageSummary[]>()
