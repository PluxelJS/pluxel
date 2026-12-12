import { existsSync, globSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, type UserConfig } from 'vite-plus'
import lint from './oxlint.config'
import fmt from './oxfmt.config'
import { nativeConsumerPackages, repositoryPackages } from './scripts/repository-packages.mjs'

type Task = Exclude<NonNullable<NonNullable<UserConfig['run']>['tasks']>[string], string | string[]>

export default defineConfig(() => {
	const packages = repositoryPackages.filter(({ kind }) => kind !== 'root')
	// These tasks compile Typst's native binding or consume it in a full application.
	// Keep their complete build/test/typecheck path in workspace:verify for local use.
	const nativeConsumers = nativeConsumerPackages
	const ciPackages = packages.filter(({ manifest }) => !nativeConsumers.has(manifest.name))
	const ciPlugins = ciPackages.filter(({ kind }) => kind === 'plugin')
	const ciProjects = ciPackages.filter(({ kind }) => kind === 'project')
	const ciDedicatedPackages = new Set(['@pluxel/rolldown', '@pluxel/services', '@pluxel/host-vite'])
	const ciCorePackages = ciPackages.filter(
		({ kind, manifest }) =>
			(kind === 'package' || kind === 'vendor') && !ciDedicatedPackages.has(manifest.name),
	)
	// Plan B: `vp lint --type-aware --type-check` is the single authoritative whole-repo typechecker.
	// Only run supplemental `tsc --noEmit` for packages/files excluded by `oxlint.config.ts`
	// (`vendor/**`, `**/*.typecheck.*`, non-default tsconfigs like `tsconfig.control.json`, and `scripts/tsconfig.json`).
	const requiresSupplementalTypecheck = (pkg: (typeof packages)[number]) =>
		pkg.kind === 'vendor' ||
		globSync('**/*.typecheck.{ts,tsx,mts,cts}', {
			cwd: pkg.packageRoot,
			exclude: ['**/node_modules/**', '**/dist/**'],
		}).length > 0 ||
		globSync('tsconfig.*.json', {
			cwd: pkg.packageRoot,
			exclude: ['tsconfig.build.json', '**/node_modules/**', '**/dist/**'],
		}).length > 0
	const i18nPrepDeps = (selected: typeof packages) =>
		selected
			.filter(({ packageRoot }) => existsSync(resolve(packageRoot, 'project.inlang/settings.json')))
			.map(({ manifest }) => `${manifest.name}#prepare-i18n`)
	const supplementalTypecheckDeps = (selected: typeof packages) =>
		selected
			.filter((pkg) => pkg.manifest.scripts?.typecheck && requiresSupplementalTypecheck(pkg))
			.map(({ manifest }) => `${manifest.name}#check-types`)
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
						? `node scripts/check-source-declarations.mjs && node scripts/check-emitted-declarations.mjs --scope ${scope}`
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
				'vp test run --dir scripts repository-packages.test.mjs prepare-npm-publishing.test.mjs check-source-declarations.test.mjs check-emitted-declarations.test.mjs vite-tasks.test.mjs && node scripts/check-repository-governance.mjs',
			dependsOn: ['catalog:check'],
			cache: false,
		},
		'source-declarations:check': {
			command: 'node scripts/check-source-declarations.mjs',
			cache: false,
		},
		'emitted-declarations:check': {
			command: 'node scripts/check-emitted-declarations.mjs',
			cache: false,
		},
		'bench:core:compare': { command: 'scripts/core-bench-compare.sh', cache: false },
		tegami: { command: 'node scripts/tegami.mts', cache: false },
		'lint:plugins': {
			command: 'node packages/cli/bin/pluxel.mjs lint --workspace',
			dependsOn: ['@pluxel/cli#compile', '@pluxel/rolldown#compile'],
			cache: false,
		},
		// Plugin builds already run `lintPluginPackage` in preflight; verify/CI only needs
		// Pluxel author-source linting for non-plugin application packages.
		'lint:applications': {
			command: 'node packages/cli/bin/pluxel.mjs lint --workspace --scope applications',
			dependsOn: ['@pluxel/cli#compile', '@pluxel/rolldown#compile'],
			cache: false,
		},
		'verify:typecheck': {
			command: 'tsc --noEmit --pretty false -p scripts/tsconfig.json',
			dependsOn: supplementalTypecheckDeps(packages),
			cache: false,
		},
		'verify:prep': {
			command: [],
			// Typed lint consumes framework/plugin declarations and lightweight project codegen,
			// never full leaf app bundles such as the 690-page docs SSG build.
			dependsOn: [
				...packages
					.filter(({ kind, manifest }) => kind !== 'project' && manifest.scripts?.build)
					.map(({ manifest }) => `${manifest.name}#compile`),
				'@pluxel-example/host-targets-plugins#compile',
				'pluxel-docs#prepare:docs',
				'@pluxel/plugins-host#compile-report-card-css',
				'@pluxel-example/host-wxt#prepare',
				...i18nPrepDeps(packages),
			],
			cache: false,
		},
		'verify:checks': {
			command: 'vp fmt --check && vp lint --type-aware --type-check',
			dependsOn: ['verify:prep', 'lint:applications'],
			cache: false,
		},
		'workspace:verify': {
			command: [],
			dependsOn: [
				'verify:checks',
				'verify:typecheck',
				'worksplit:native:check',
				'governance:check',
				'workspace:build',
				'workspace:test',
			],
			cache: false,
		},
		'ci:typecheck-extra': {
			command: 'tsc --noEmit --pretty false -p scripts/tsconfig.json',
			dependsOn: supplementalTypecheckDeps(ciPackages),
			cache: false,
		},
		'ci:prep': {
			command: [],
			dependsOn: [
				...ciPackages
					.filter(({ kind, manifest }) => kind !== 'project' && manifest.scripts?.build)
					.map(({ manifest }) => `${manifest.name}#compile`),
				'@pluxel-example/host-targets-plugins#compile',
				'pluxel-docs#prepare:docs',
				'@pluxel-example/host-wxt#prepare',
				...i18nPrepDeps(ciPackages),
			],
			cache: false,
		},
		'ci:checks': {
			// Formatting remains repository-wide. Typed lint needs the selected package declarations.
			command: `vp fmt --check && vp lint --type-aware --type-check ${nativeIgnoreFlags}`,
			dependsOn: ['ci:prep', 'lint:applications'],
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
		'ci:core': {
			command: [],
			dependsOn: [
				'governance:check',
				'worksplit:native:check',
				'ci:typecheck-extra',
				...ciCorePackages
					.filter(({ manifest }) => manifest.scripts?.build)
					.map(({ manifest }) => `${manifest.name}#compile`),
				...ciCorePackages
					.filter(({ manifest }) => manifest.scripts?.test)
					.map(({ manifest }) => `${manifest.name}#check-tests`),
			],
			cache: false,
		},
		'ci:rolldown': {
			command: [],
			dependsOn: ['@pluxel/rolldown#compile', '@pluxel/rolldown#check-tests'],
			cache: false,
		},
		'ci:services-vite': {
			command: [],
			dependsOn: [
				'@pluxel/services#compile',
				'@pluxel/services#check-tests',
				'@pluxel/host-vite#compile',
				'@pluxel/host-vite#check-tests',
			],
			cache: false,
		},
		'ci:plugins-checks': {
			command:
				'node scripts/check-source-declarations.mjs && node scripts/check-emitted-declarations.mjs --scope ci',
			dependsOn: ['ci:checks', 'plugins:test', 'ci:smoke'],
			cache: false,
		},
		'ci:apps-docs': {
			command: [],
			dependsOn: [
				...ciProjects
					.filter(({ manifest }) => manifest.scripts?.build)
					.map(({ manifest }) => `${manifest.name}#compile`),
				...ciProjects
					.filter(({ manifest }) => manifest.scripts?.test)
					.map(({ manifest }) => `${manifest.name}#check-tests`),
			],
			cache: false,
		},
		'workspace:ci': {
			command: [],
			dependsOn: [
				'ci:core',
				'ci:rolldown',
				'ci:services-vite',
				'ci:plugins-checks',
				'ci:apps-docs',
			],
			cache: false,
		},
		'plugins:checks': {
			command: `vp fmt --check plugins && vp lint --type-aware --type-check plugins ${nativeIgnoreFlags}`,
			dependsOn: ['plugins:build', ...i18nPrepDeps(ciPlugins)],
			cache: false,
		},
		'plugins:ci': {
			command: [],
			dependsOn: [
				'plugins:checks',
				'governance:check',
				'plugins:build',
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
