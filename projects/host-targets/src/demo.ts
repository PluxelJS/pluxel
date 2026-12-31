import { createScriptScope, type ScriptSdk } from '@pluxel/agent-sdk/host'
import { formatPluginNodeReference, resolvePluginNodeAddress } from '@pluxel/core'
import type { PluginHost, PluginApplyReport } from '@pluxel/host'
import type { DemoHost, DemoResult } from './protocol'

export { demoApplication } from './demo-plugins'

type ConsumerTarget =
	| typeof import('@pluxel-example/host-targets-plugins').Consumer
	| typeof import('@pluxel-example/host-targets-plugins/control').Consumer
type DemoInvocation = { consumer: ConsumerTarget; target: DemoHost; signal?: AbortSignal }

export async function runDemo(host: PluginHost, input: DemoInvocation): Promise<DemoResult> {
	await using scope = createScriptScope({ ctx: host.ctx, signal: input.signal })
	return await readDemo(scope.sdk, input)
}

export async function readDemo(
	sdk: ScriptSdk,
	{ consumer, target, signal }: DemoInvocation,
): Promise<DemoResult> {
	const { instance } = await sdk.plugin(consumer).instance()
	const greeting = await instance.greet(signal)
	return {
		host: target,
		plugin: formatPluginNodeReference(resolvePluginNodeAddress(consumer)),
		...greeting,
	}
}

export function assertDemoUpdate(report: PluginApplyReport | undefined) {
	if (!report) return
	const issues = report.reconciliation
	if (issues.length > 0) throw new Error(issues.map((issue) => issue.message).join('\n'))
	if (report.core.status === 'committed' && !report.core.summary.lifecycleReport.ok)
		throw new Error(
			report.core.summary.lifecycleReport.issues.map((issue) => issue.message).join('\n'),
		)
}
