import { workspaceTestTasks } from '@pluxel/rolldown/workspace/starter'
import { defineConfig } from 'vite-plus'
import lint from './oxlint.config'
import fmt from './oxfmt.config'

export default defineConfig({
	fmt,
	lint: { ...lint, options: { typeAware: true, typeCheck: true } },
	run: {
		cache: { scripts: false, tasks: true },
		tasks: {
			'governance:check': {
				command: 'pluxel workspace doctor && node scripts/check-workspace-governance.mjs',
				cache: false,
			},
			'verify:checks': { command: 'pluxel workspace doctor && vp run check', cache: false },
			'workspace:build': { command: [], dependsOn: ['@example/host#compile'] },
			'workspace:test': {
				command: [],
				dependsOn: await workspaceTestTasks(import.meta.dirname),
			},
			'workspace:verify': {
				command: [],
				cache: false,
				dependsOn: ['verify:checks', 'workspace:test', 'workspace:build'],
			},
		},
	},
})
