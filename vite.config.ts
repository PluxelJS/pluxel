import { defineConfig, type UserConfig } from 'vite-plus'
import lint from './oxlint.config'
import fmt from './oxfmt.config'
import { repositoryPackages } from './scripts/repository-packages.mjs'

type Task = Exclude<NonNullable<NonNullable<UserConfig['run']>['tasks']>[string], string | string[]>

export default defineConfig(() => {
	const packages = repositoryPackages.filter(({ kind }) => kind !== 'root')
	// These tasks compile Typst's native binding or consume it in a full application.
	// Keep their complete build/test/typecheck path in workspace:verify for local use.
	const nativeConsumers = new Set([
		'@pluxel/plugin-typst',
		'@pluxel/plugin-takumi-markdown',
		'@pluxel/plugins-host',
		'@pluxel-example/typst-agent-workspace',
	])
	const ciPackages = packages.filter(({ manifest }) => !nativeConsumers.has(manifest.name))
	const ciPlugins = ciPackages.filter(({ kind }) => kind === 'plugin')
	const nativeIgnoreFlags = packages
		.filter(({ manifest }) => nativeConsumers.has(manifest.name))
		.map(({ directory }) => `--ignore-pattern '${directory}/**'`)
		.join(' ')
	// Explicit task edges avoid cycles in the publishing dependency graph.
	const tasks: Record<string, Task> = {}
	const sourceTargets = process.env.PLUXEL_SOURCE_BUILD_TARGETS
	if (sourceTargets !== undefined) {
		const names: unknown = JSON.parse(sourceTargets)
		if (!Array.isArray(names) || names.length === 0)
			throw new Error('Expected PLUXEL_SOURCE_BUILD_TARGETS to be a nonempty package-name array.')
		const dependsOn = names.map((name) => {
			const pkg = packages.find(({ manifest }) => manifest.name === name)
			const scripts = pkg?.manifest.scripts
			if (!scripts?.build) throw new Error(`Unknown source build target: ${name}`)
			const task =
				scripts.build === 'vp run compile' && !scripts.prebuild && !scripts.postbuild
					? 'compile'
					: 'build'
			return `${name}#${task}`
		})
		tasks['source:compile'] = { command: [], dependsOn, cache: false }
	}
	for (const [scope, selected] of Object.entries({
		workspace: packages,
		ci: ciPackages,
		plugins: ciPlugins,
	})) {
		for (const [script, task] of Object.entries({
			build: 'compile',
			typecheck: 'check-types',
			test: 'check-tests',
		})) {
			tasks[`${scope}:${script}`] = {
				command:
					script === 'build'
						? 'node scripts/check-source-declarations.mjs'
						: script === 'typecheck' && scope !== 'plugins'
							? 'tsc --noEmit --pretty false -p scripts/tsconfig.json'
							: [],
				cache: false,
				dependsOn: selected
					.filter(({ manifest }) => manifest.scripts?.[script])
					.map(({ manifest }) => `${manifest.name}#${task}`),
			}
		}
	}
	Object.assign(tasks, {
		'worksplit:native:check': {
			command: 'node scripts/check-worksplit-native.mjs packages/workbench plugins/render/typst',
			dependsOn: ['@worksplit/react#compile'],
			cache: false,
		},
		pncat: { command: 'node vendor/pncat/bin/pncat.mjs', cache: false },
		'catalog:check': {
			command: 'node packages/cli/bin/pluxel.mjs workspace sync --check',
			dependsOn: ['@pluxel/cli#compile'],
			cache: false,
		},
		'governance:check': {
			command:
				'vp test run --dir scripts repository-packages.test.mjs prepare-npm-publishing.test.mjs check-source-declarations.test.mjs vite-tasks.test.mjs && node scripts/check-repository-governance.mjs',
			dependsOn: ['catalog:check'],
			cache: false,
		},
		'source-declarations:check': {
			command: 'node scripts/check-source-declarations.mjs',
			cache: false,
		},
		'bench:core:compare': { command: 'scripts/core-bench-compare.sh', cache: false },
		tegami: { command: 'node scripts/tegami.mts', cache: false },
		'lint:plugins': {
			command: 'node packages/cli/bin/pluxel.mjs lint --workspace',
			dependsOn: ['@pluxel/cli#compile', '@pluxel/rolldown#compile'],
			cache: false,
		},
		// Keep expensive workspace-wide phases observable and ordered. Package tests and
		// typechecks both fan out over the same dependency graph, while typed lint needs
		// the declarations produced by build; running all three roots together saturates
		// CPU and memory without reducing the critical path.
		'verify:build': {
			command: [],
			dependsOn: ['workspace:build'],
			cache: false,
		},
		'verify:typecheck': {
			command: [],
			dependsOn: ['verify:build', 'workspace:typecheck'],
			cache: false,
		},
		'verify:test': {
			command: [],
			dependsOn: ['verify:typecheck', 'workspace:test'],
			cache: false,
		},
		'verify:lint': {
			command: [],
			dependsOn: ['verify:test', 'verify:checks'],
			cache: false,
		},
		'verify:checks': {
			command: 'vp run check',
			// Typed lint consumes package declarations, including generated Plugin exports.
			dependsOn: ['workspace:build'],
			cache: false,
		},
		'workspace:verify': {
			command: [],
			dependsOn: ['verify:lint', 'worksplit:native:check', 'governance:check'],
			cache: false,
		},
		'ci:checks': {
			// Formatting remains repository-wide. Typed lint needs the selected package declarations.
			command: `vp fmt --check && vp lint --type-aware --type-check ${nativeIgnoreFlags}`,
			dependsOn: ['ci:build', 'lint:plugins'],
			cache: false,
		},
		'ci:smoke': {
			dependsOn: ['@pluxel/plugin-typst#check-wasm'],
			command: [
				'vp test run --config vite.config.ts',
				'plugins/render/typst/tests/preview.test.ts',
				'plugins/render/typst/tests/source-navigation.test.ts',
			].join(' '),
			cache: false,
		},
		'workspace:ci': {
			command: [],
			dependsOn: [
				'ci:checks',
				'worksplit:native:check',
				'governance:check',
				'ci:build',
				'ci:typecheck',
				'ci:test',
				'ci:smoke',
			],
			cache: false,
		},
		'plugins:checks': {
			command: `vp fmt --check plugins && vp lint --type-aware --type-check plugins ${nativeIgnoreFlags}`,
			dependsOn: ['plugins:build'],
			cache: false,
		},
		'plugins:ci': {
			command: [],
			dependsOn: [
				'plugins:checks',
				'governance:check',
				'plugins:build',
				'plugins:typecheck',
				'plugins:test',
				'ci:smoke',
			],
			cache: false,
		},
	} satisfies Record<string, Task>)
	return {
		fmt,
		lint,
		run: { cache: { scripts: false, tasks: true }, tasks },
	}
})
