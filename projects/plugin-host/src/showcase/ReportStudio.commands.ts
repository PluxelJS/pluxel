import { definePluginRef } from '@pluxel/core'
import { defineCommandSpec, definePluginCommands } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'
import type { ReportStudioPlugin } from './ReportStudio'
import { MAX_TITLE_LENGTH, SHOWCASE_ENGINES } from './ReportStudio.contracts'

const ReportStudioRef = definePluginRef<ReportStudioPlugin>()

export const reportStudioCommands = definePluginCommands(ReportStudioRef, {
	generate: defineCommandSpec({
		title: 'Generate Report Preview',
		description: 'Render, cache and publish one Report Studio preview.',
		input: Type.Object({
			title: Type.String({ minLength: 1, maxLength: MAX_TITLE_LENGTH }),
			engine: Type.Union(SHOWCASE_ENGINES.map((engine) => Type.Literal(engine))),
		}),
		output: Type.Object({
			id: Type.String(),
			engine: Type.Union(SHOWCASE_ENGINES.map((engine) => Type.Literal(engine))),
			byteLength: Type.Integer(),
			objectKey: Type.String(),
			cacheHit: Type.Boolean(),
		}),
		annotations: { effect: 'write' },
	}),
	clearCache: defineCommandSpec({
		title: 'Clear Report Cache',
		description: 'Clear the Report Studio caller-owned preview cache.',
		input: Type.Object({}),
		output: Type.Null(),
		annotations: { effect: 'destructive', idempotent: true },
	}),
})
