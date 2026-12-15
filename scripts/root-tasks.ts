import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
	PLUXEL_TASK_UNTRACKED_ENV,
	type ViteTask as Task,
	type ViteTaskCache as TaskCache,
} from '../packages/rolldown/src/config/task-cache'
import { nativeConsumerPackages, repositoryPackages } from './repository-packages.mjs'

type TaskInput = NonNullable<TaskCache['input']>

function rootCache(input: TaskInput): TaskCache {
	return {
		output: [],
		input,
		env: ['NODE_ENV'],
		untrackedEnv: [...PLUXEL_TASK_UNTRACKED_ENV],
	}
}

const SUPPLEMENTAL_TYPECHECK_FILE_RE = /\.typecheck\.(?:ts|tsx|mts|cts)$/
const SUPPLEMENTAL_TYPECHECK_SKIP_DIRS = new Set([
	'node_modules',
	'dist',
	'.git',
	'.pluxel',
	'.output',
	'.wxt',
	'.source',
	'.cache',
	'.vercel',
	'.tmp',
	'.turbo',
	'public',
	'native',
	'coverage',
])

function hasSupplementalTypecheckFiles(packageRoot: string): boolean {
	let rootEntries
	try {
		rootEntries = readdirSync(packageRoot, { withFileTypes: true })
	} catch {
		return false
	}
	const pendingDirs: string[] = []
	for (let i = 0; i < rootEntries.length; i++) {
		const entry = rootEntries[i]!
		const name = entry.name
		if (entry.isDirectory()) {
			if (!SUPPLEMENTAL_TYPECHECK_SKIP_DIRS.has(name)) {
				pendingDirs.push(join(packageRoot, name))
			}
			continue
		}
		if (
			(name.startsWith('tsconfig.') &&
				name.endsWith('.json') &&
				name !== 'tsconfig.json' &&
				name !== 'tsconfig.build.json') ||
			SUPPLEMENTAL_TYPECHECK_FILE_RE.test(name)
		) {
			return true
		}
	}
	while (pendingDirs.length > 0) {
		const dir = pendingDirs.pop()!
		let entries
		try {
			entries = readdirSync(dir, { withFileTypes: true })
		} catch {
			continue
		}
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i]!
			const name = entry.name
			if (entry.isDirectory()) {
				if (!SUPPLEMENTAL_TYPECHECK_SKIP_DIRS.has(name)) {
					pendingDirs.push(join(dir, name))
				}
			} else if (SUPPLEMENTAL_TYPECHECK_FILE_RE.test(name)) {
				return true
			}
		}
	}
	return false
}

export function createRootTasks(): Record<string, Task> {
	const packages = repositoryPackages.filter(({ kind }) => kind !== 'root')
	// These tasks compile Typst's native binding or consume it in a full application.
	// Keep their complete build/test/typecheck path in workspace:verify for local use.
	const nativeConsumers = nativeConsumerPackages
	const ciPackages = packages.filter(({ manifest }) => !nativeConsumers.has(manifest.name))
	const ciPlugins = ciPackages.filter(({ kind }) => kind === 'plugin')
	const ciProjects = ciPackages.filter(({ kind }) => kind === 'project')
	const ciAppProjects = ciProjects.filter(({ manifest }) => manifest.name !== 'pluxel-docs')
	const ciVendorPackages = ciPackages.filter(({ kind }) => kind === 'vendor')
	const ciFrameworkPackages = ciPackages.filter(
		({ kind }) => kind === 'package' || kind === 'vendor',
	)
	const ciDedicatedPackages = new Set(['@pluxel/rolldown', '@pluxel/services', '@pluxel/host-vite'])
	const ciCorePackages = ciPackages.filter(
		({ kind, manifest }) => kind === 'package' && !ciDedicatedPackages.has(manifest.name),
	)
	// Plan B: `vp lint --type-aware --type-check` is the single authoritative whole-repo typechecker.
	// Only run supplemental `tsc --noEmit` for packages/files excluded by `oxlint.config.ts`
	// (`vendor/**`, `**/*.typecheck.*`, non-default tsconfigs like `tsconfig.control.json`, and `scripts/tsconfig.json`).
	const supplementalTypecheckCache = new Map<string, boolean>()
	const requiresSupplementalTypecheck = (pkg: (typeof packages)[number]) => {
		if (pkg.kind === 'vendor') return true
		const cached = supplementalTypecheckCache.get(pkg.packageRoot)
		if (cached !== undefined) return cached
		const required = hasSupplementalTypecheckFiles(pkg.packageRoot)
		supplementalTypecheckCache.set(pkg.packageRoot, required)
		return required
	}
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
	const scriptsTypecheckInputs: TaskInput = [
		'tsconfig.json',
		'scripts/tsconfig.json',
		'*.config.ts',
		'scripts/**/*.ts',
		'scripts/**/*.mts',
		'scripts/**/*.mjs',
		'scripts/**/*.d.mts',
		'packages/*/vite*.config.ts',
		'packages/workbench/shell/vite*.config.ts',
		'plugins/*/vite*.config.ts',
		'plugins/*/*/vite*.config.ts',
		'projects/*/vite*.config.ts',
		'projects/*/*/vite*.config.ts',
		'projects/docs/scripts/example-theme-variants.ts',
		'vendor/eventure/vite.config.ts',
		'vendor/pncat/vite.config.ts',
		'packages/*/package.json',
		'packages/*/dist/**/*.d.{ts,mts,cts}',
		'pnpm-lock.yaml',
		'mise.toml',
		'!**/node_modules/**',
	]
	const emittedDeclarationInputs: TaskInput = [
		'scripts/check-emitted-declarations.mjs',
		'scripts/repository-packages.mjs',
		'packages/*/package.json',
		'packages/*/dist/**/*.d.{ts,mts,cts}',
		'plugins/*/package.json',
		'plugins/*/dist/**/*.d.{ts,mts,cts}',
		'plugins/*/*/package.json',
		'plugins/*/*/dist/**/*.d.{ts,mts,cts}',
		'vendor/*/package.json',
		'vendor/*/dist/**/*.d.{ts,mts,cts}',
		'vendor/split-like-vscode/packages/*/package.json',
		'vendor/split-like-vscode/packages/*/dist/**/*.d.{ts,mts,cts}',
		'pnpm-workspace.yaml',
		'pnpm-lock.yaml',
		'mise.toml',
	]
	Object.assign(tasks, {
		'worksplit:native:check': {
			command: 'node scripts/check-worksplit-native.mjs packages/workbench plugins/render/typst',
			dependsOn: ['@worksplit/react#compile'],
			cache: rootCache([
				'scripts/check-worksplit-native.mjs',
				'packages/workbench/package.json',
				'plugins/render/typst/package.json',
				'vendor/split-like-vscode/packages/react/native-dependencies/**',
				'patches/**',
				'vendor/split-like-vscode/patches/**',
				'pnpm-lock.yaml',
				'mise.toml',
			]),
		},
		pncat: { command: 'node vendor/pncat/bin/pncat.mjs', cache: false },
		'catalog:check': {
			command: 'node packages/cli/bin/pluxel.mjs workspace sync --check',
			dependsOn: ['@pluxel/cli#compile'],
			cache: rootCache([
				'packages/cli/bin/**',
				'packages/cli/dist/**',
				'pnpm-workspace.yaml',
				'pncat.config.ts',
				'package.json',
				'**/package.json',
				'pnpm-lock.yaml',
				'mise.toml',
				'!local-projects/**',
				'!**/node_modules/**',
				'!**/dist/**',
				'!**/.pluxel/**',
				'!**/.tmp/**',
			]),
		},
		'governance:check': {
			command:
				'vp test run --dir scripts repository-packages.test.mjs prepare-npm-publishing.test.mjs check-source-declarations.test.mjs check-emitted-declarations.test.mjs vite-tasks.test.mjs && node scripts/check-repository-governance.mjs',
			dependsOn: ['catalog:check'],
			cache: rootCache([
				'scripts/**',
				'packages/rolldown/src/config/vite-config-scan.ts',
				'packages/*/src/**',
				'plugins/*/src/**',
				'plugins/*/*/src/**',
				'projects/*/src/**',
				'projects/*/*/src/**',
				'**/package.json',
				'**/vite.config.ts',
				'**/vite.*.ts',
				'projects/docs/scripts/example-theme-variants.ts',
				'LICENSE',
				'packages/*/LICENSE',
				'plugins/*/LICENSE',
				'plugins/*/*/LICENSE',
				'.tegami/**',
				'pnpm-workspace.yaml',
				'pnpm-lock.yaml',
				'mise.toml',
				'!local-projects/**',
				'!**/node_modules/**',
				'!**/dist/**',
				'!**/.pluxel/**',
				'!**/.tmp/**',
				'!**/.output/**',
				'!**/.source/**',
			]),
		},
		'source-declarations:check': {
			command: 'node scripts/check-source-declarations.mjs',
			cache: rootCache([
				'scripts/check-source-declarations.mjs',
				'packages/**/*.d.{ts,mts,cts}',
				'packages/**/*.d.{ts,mts,cts}.map',
				'plugins/**/*.d.{ts,mts,cts}',
				'plugins/**/*.d.{ts,mts,cts}.map',
				'projects/**/*.d.{ts,mts,cts}',
				'projects/**/*.d.{ts,mts,cts}.map',
				'vendor/**/*.d.{ts,mts,cts}',
				'vendor/**/*.d.{ts,mts,cts}.map',
				'mise.toml',
				'!**/node_modules/**',
				'!**/dist/**',
				'!**/public/**',
				'!**/.pluxel/**',
				'!**/.vercel/**',
				'!plugins/render/typst/native/.build/**',
				'!projects/embedded-launcher/native/vendor/**',
				'!projects/host-llrt/native/vendor/**',
			]),
		},
		'emitted-declarations:check': {
			command: 'node scripts/check-emitted-declarations.mjs',
			cache: rootCache(emittedDeclarationInputs),
		},
		'ci:emitted-declarations': {
			command: 'node scripts/check-emitted-declarations.mjs --scope ci',
			dependsOn: ['ci:prep'],
			cache: rootCache([
				...emittedDeclarationInputs,
				'!plugins/render/typst/**',
				'!plugins/render/takumi-markdown/**',
			]),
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
			cache: rootCache([
				'packages/cli/bin/**',
				'packages/cli/dist/**',
				'packages/rolldown/dist/**',
				'packages/rolldown/plugin-lint.config.mjs',
				'projects/**',
				'packages/*/package.json',
				'plugins/*/package.json',
				'plugins/*/*/package.json',
				'pnpm-workspace.yaml',
				'pnpm-lock.yaml',
				'tsconfig.json',
				'mise.toml',
				'!**/node_modules/**',
				'!**/dist/**',
				'!**/.pluxel/**',
				'!**/.output/**',
				'!**/.wxt/**',
				'!**/.source/**',
				'!**/.cache/**',
				'!**/.vercel/**',
				'!**/.tmp/**',
				'!projects/*/build/**',
			]),
		},
		'verify:typecheck': {
			command: 'tsc --noEmit --pretty false -p scripts/tsconfig.json',
			dependsOn: supplementalTypecheckDeps(packages),
			cache: rootCache(scriptsTypecheckInputs),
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
			dependsOn: supplementalTypecheckDeps(ciPackages.filter(({ kind }) => kind !== 'vendor')),
			cache: rootCache(scriptsTypecheckInputs),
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
		'ci:prep:framework': {
			command: [],
			dependsOn: [
				...ciFrameworkPackages
					.filter(({ manifest }) => manifest.scripts?.build)
					.map(({ manifest }) => `${manifest.name}#compile`),
				...i18nPrepDeps(ciFrameworkPackages),
			],
			cache: false,
		},
		'ci:fmt': {
			command: 'vp fmt --check',
			cache: false,
		},
		'ci:lint:packages': {
			command:
				'vp lint --type-aware --type-check packages scripts oxfmt.config.ts oxlint.config.ts pncat.config.ts vite.config.ts',
			dependsOn: ['ci:prep:framework'],
			cache: rootCache([
				'packages/**',
				'scripts/**',
				'oxfmt.config.ts',
				'oxlint.config.ts',
				'pncat.config.ts',
				'vite.config.ts',
				'tsconfig.json',
				'package.json',
				'pnpm-workspace.yaml',
				'pnpm-lock.yaml',
				'mise.toml',
				'vendor/*/dist/**',
				'vendor/*/package.json',
				'vendor/split-like-vscode/packages/*/dist/**',
				'vendor/split-like-vscode/packages/*/package.json',
				'!**/node_modules/**',
				'!**/.pluxel/**',
				'!packages/workbench/public/**',
				'!**/tsconfig*.tsbuildinfo',
				'!**/.turbo/**',
			]),
		},
		'ci:lint:plugins': {
			command: `vp lint --type-aware --type-check plugins ${nativeIgnoreFlags}`,
			dependsOn: ['ci:prep'],
			cache: rootCache([
				'plugins/**',
				'packages/*/dist/**',
				'packages/*/package.json',
				'vendor/*/dist/**',
				'vendor/*/package.json',
				'vendor/split-like-vscode/packages/*/dist/**',
				'vendor/split-like-vscode/packages/*/package.json',
				'oxlint.config.ts',
				'tsconfig.json',
				'pnpm-lock.yaml',
				'mise.toml',
				'!**/node_modules/**',
				'!**/.pluxel/**',
				'!**/tsconfig*.tsbuildinfo',
				'!**/.turbo/**',
				'!plugins/render/typst/**',
				'!plugins/render/takumi-markdown/**',
			]),
		},
		'ci:lint:projects': {
			command: `vp lint --type-aware --type-check projects ${nativeIgnoreFlags}`,
			dependsOn: ['ci:prep'],
			cache: rootCache([
				'projects/**',
				'docs/**',
				'packages/*/dist/**',
				'packages/*/package.json',
				'plugins/*/dist/**',
				'plugins/*/package.json',
				'plugins/*/*/dist/**',
				'plugins/*/*/package.json',
				'plugins/package-manager/src/**',
				'oxlint.config.ts',
				'tsconfig.json',
				'pnpm-lock.yaml',
				'mise.toml',
				'!**/node_modules/**',
				'!**/.pluxel/**',
				'!**/tsconfig*.tsbuildinfo',
				'!**/.turbo/**',
				'!projects/docs/dist/**',
				'!projects/docs/.source/**',
				'!projects/docs/.vercel/**',
				'!projects/docs/.cache/**',
				'!projects/plugin-market/dist/**',
				'!projects/host-wxt/.output/**',
				'!projects/host-llrt/build/**',
				'!projects/plugin-host/**',
				'!projects/typst-agent-workspace/**',
			]),
		},
		'ci:checks': {
			// Formatting remains repository-wide; typed lint runs in three cached domain tasks.
			command: [],
			dependsOn: [
				'ci:fmt',
				'ci:lint:packages',
				'ci:lint:plugins',
				'ci:lint:projects',
				'lint:applications',
			],
			cache: false,
		},
		'ci:smoke': {
			dependsOn: ['@pluxel/plugin-typst#check-wasm'],
			command: [
				'vp test run --config vite.config.ts',
				'plugins/render/typst/tests/preview.test.ts',
				'plugins/render/typst/tests/source-navigation.test.ts',
			].join(' '),
			cache: rootCache([
				'plugins/render/typst/src/**',
				'plugins/render/typst/tests/preview.test.ts',
				'plugins/render/typst/tests/source-navigation.test.ts',
				'plugins/render/typst/package.json',
				'vite.config.ts',
				'scripts/root-tasks.ts',
				'tsconfig.json',
				'pnpm-lock.yaml',
				'mise.toml',
			]),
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
					.map(({ manifest }) =>
						manifest.name === '@pluxel/host'
							? '@pluxel/host#check-tests-node'
							: `${manifest.name}#check-tests`,
					),
			],
			cache: false,
		},
		'ci:browser': {
			command: [],
			dependsOn: ['@pluxel/host#check-tests-browser'],
			cache: false,
		},
		'ci:vendor': {
			command: [],
			dependsOn: [
				...ciVendorPackages
					.filter(({ manifest }) => manifest.scripts?.build)
					.map(({ manifest }) => `${manifest.name}#compile`),
				...ciVendorPackages
					.filter(({ manifest }) => manifest.scripts?.typecheck)
					.map(({ manifest }) => `${manifest.name}#check-types`),
				...ciVendorPackages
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
		'ci:plugins': {
			command: [],
			dependsOn: ['plugins:test', 'ci:smoke'],
			cache: false,
		},
		'ci:repo-checks': {
			command: [],
			dependsOn: ['ci:checks', 'source-declarations:check', 'ci:emitted-declarations'],
			cache: false,
		},
		'ci:apps': {
			command: [],
			dependsOn: [
				...ciAppProjects
					.filter(({ manifest }) => manifest.scripts?.build)
					.map(({ manifest }) => `${manifest.name}#compile`),
				...ciAppProjects
					.filter(({ manifest }) => manifest.scripts?.test)
					.map(({ manifest }) => `${manifest.name}#check-tests`),
			],
			cache: false,
		},
		'ci:docs': {
			command: [],
			dependsOn: ['pluxel-docs#compile', 'pluxel-docs#check-types'],
			cache: false,
		},
		'workspace:ci': {
			command: [],
			dependsOn: [
				'ci:core',
				'ci:browser',
				'ci:vendor',
				'ci:rolldown',
				'ci:services-vite',
				'ci:plugins',
				'ci:repo-checks',
				'ci:apps',
				'ci:docs',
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
	return tasks
}
