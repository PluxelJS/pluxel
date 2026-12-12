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
			'check-workspace': {
				command:
					'pluxel lint --workspace && node scripts/check-workspace-governance.mjs && vp check',
				dependsOn: ['@example/domain#compile'],
				cache: false,
			},
			'fix-workspace': {
				command:
					'pluxel lint --workspace --fix && vp check --fix && node scripts/check-workspace-governance.mjs',
				dependsOn: ['@example/domain#compile'],
				cache: false,
			},
			'verify:checks': {
				// `workspace:build` already builds and preflights every workspace plugin package.
				command:
					'pluxel lint --workspace --scope applications && node scripts/check-workspace-governance.mjs && pluxel workspace doctor && vp check',
				dependsOn: ['workspace:build'],
				cache: false,
			},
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
