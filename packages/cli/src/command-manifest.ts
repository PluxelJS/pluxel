import { lazy, type SubCommandable } from 'gunshi'
import { agentHostCommands, devCommonArgs } from '@pluxel/agent-sdk/internal/cli'

export const docsCommandArgs = {
	path: {
		type: 'positional',
		description: 'Path below the upstream docs directory',
		default: 'development/index.md',
	},
} as const

export const docsCommandDefinition = {
	name: 'docs',
	description: 'Read Pluxel documentation from the current development source',
	args: docsCommandArgs,
} as const

export const lintCommandDefinition = {
	name: 'lint',
	description: 'Check Plugin packages and Pluxel application source',
	args: {
		root: { type: 'string', default: '.', description: 'Plugin package or workspace directory' },
		workspace: {
			type: 'boolean',
			description: 'Check Plugin packages and applications in the workspace',
		},
		scope: {
			type: 'enum',
			default: 'all',
			choices: ['all', 'plugins', 'applications'],
			description: 'Limit workspace lint to plugins, applications, or all packages',
		},
		rules: { type: 'boolean', description: 'List Pluxel source rules and their remediation' },
		fix: { type: 'boolean', description: 'Apply source and package.json repairs' },
	},
} as const

export const findPluginSourcesDefinition = {
	name: 'find-plugin-sources',
	description: 'Locate plugin declarations and addresses in packages and directories',
	args: {
		targets: {
			type: 'positional',
			multiple: true,
			description: 'One or more npm package names or directory paths (e.g. ./src or .)',
		},
		root: { type: 'string', description: 'Root for package and directory lookup (default: cwd)' },
		'app-entry': {
			type: 'string',
			description: 'Source application entry relative to --root (the application source root)',
		},
		json: {
			type: 'boolean',
			description: 'Print full declarations and structured addresses as JSON',
		},
	},
} as const

export const resolveImportDefinition = {
	name: 'resolve-import',
	description: 'Resolve module specifiers and exported symbols to author source files',
	args: {
		specifiers: {
			type: 'positional',
			multiple: true,
			description:
				'One or more import specifiers, optionally with #Symbol (e.g. @scope/pkg/sub#foo)',
		},
		root: { type: 'string', description: 'Workspace or package root (default: cwd)' },
		from: { type: 'string', description: 'Importing file path relative to --root (or absolute)' },
		symbol: {
			type: 'string',
			description: 'Exported symbol name to trace when resolving a single specifier',
		},
		exports: {
			type: 'boolean',
			description: 'List static exports of each resolved module',
		},
		json: {
			type: 'boolean',
			description: 'Print structured resolution results as JSON',
		},
	},
} as const

export const listPackagesDefinition = {
	name: 'list-packages',
	description: 'List declared workspace packages, directories and export subpaths',
	args: {
		root: { type: 'string', description: 'Workspace root (default: cwd)' },
		filter: {
			type: 'string',
			description: 'Case-insensitive substring matching package name or relative path',
		},
		plugins: {
			type: 'boolean',
			description: 'Only show packages declaring Pluxel plugin source entries',
		},
		json: {
			type: 'boolean',
			description: 'Print full workspace package entries as JSON',
		},
	},
} as const

export const newCommandArgs = {
	dest: {
		type: 'positional',
		multiple: true,
		description: 'Destination base dir (relative to --root; auto when omitted)',
	},
	root: { type: 'string', description: 'Workspace root (auto-detect by default)' },
	template: {
		type: 'string',
		description: 'Bundled template name or explicit local path (auto/prompt by default)',
	},
	pm: {
		type: 'enum',
		description: 'Package manager override (must match template requirements)',
		choices: ['pnpm', 'npm', 'yarn', 'bun'],
	},
	force: { type: 'boolean', description: 'Overwrite existing files', default: false },
	install: {
		type: 'boolean',
		description: 'Install dependencies (default: bundled templates only)',
		negatable: true,
	},
	'dry-run': {
		type: 'boolean',
		description: 'Show the plan without touching the filesystem',
		default: false,
	},
	name: { type: 'string', description: 'Full npm name or short name, e.g. @scope/foo or foo' },
} as const

export const newCommandDefinition = {
	name: 'new',
	description: 'Scaffold from templates',
	toKebab: true,
	args: newCommandArgs,
} as const

export const i18nCommandDefinition = {
	name: 'i18n',
	description: 'Generate Paraglide messages and TypeScript declarations for a package',
	args: { root: { type: 'string', description: 'Package root', default: '.' } },
} as const

export const databaseCommonArgs = {
	root: { type: 'string', description: 'Plugin package root', default: '.' },
	schema: { type: 'string', description: 'Database schema module (auto-detected by default)' },
	out: { type: 'string', description: 'Migration directory', default: 'drizzle' },
} as const

export const databaseGenerateArgs = {
	...databaseCommonArgs,
	name: { type: 'string', description: 'Migration name passed to Drizzle Kit' },
} as const

export const databaseGenerateDefinition = {
	name: 'generate',
	description: 'Generate a checked-in Drizzle migration for the declared database dialect',
	args: databaseGenerateArgs,
} as const

export const databaseCheckArgs = {
	...databaseCommonArgs,
	against: {
		type: 'string',
		description: 'Previous release migration directory for an immutable history check',
	},
} as const

export const databaseCheckDefinition = {
	name: 'check',
	description:
		'Validate the Drizzle journal, schema drift, and optional published history (migrations evolution only)',
	args: databaseCheckArgs,
} as const

export const databaseRebaseArgs = {
	...databaseGenerateArgs,
	lineage: { type: 'string', description: 'New immutable database lineage' },
} as const

export const databaseRebaseDefinition = {
	name: 'rebase',
	description:
		'Start a fresh database lineage while preserving deployed instances (migrations evolution only)',
	args: databaseRebaseArgs,
} as const

export const databaseSubCommands = new Map<string, SubCommandable>([
	[
		'generate',
		lazy(
			() => import('./commands/database').then((module) => module.databaseGenerateCommand),
			databaseGenerateDefinition,
		),
	],
	[
		'check',
		lazy(
			() => import('./commands/database').then((module) => module.databaseCheckCommand),
			databaseCheckDefinition,
		),
	],
	[
		'rebase',
		lazy(
			() => import('./commands/database').then((module) => module.databaseRebaseCommand),
			databaseRebaseDefinition,
		),
	],
])

export const databaseCommandDefinition = {
	name: 'database',
	description: 'Generate and validate plugin database migrations',
	args: databaseCommonArgs,
	subCommands: databaseSubCommands,
} as const

export const distributionRootArgs = {
	root: { type: 'positional', description: 'Unpacked distribution root', default: '.' },
} as const

export const distributionCreateDefinition = {
	name: 'create',
	description: 'Create the deterministic artifact manifest for a finalized distribution',
	args: distributionRootArgs,
} as const

export const distributionInspectDefinition = {
	name: 'inspect',
	description: 'Compare a distribution with its artifact manifest without authenticating an issuer',
	args: distributionRootArgs,
} as const

export const distributionVerifyArgs = {
	...distributionRootArgs,
	key: {
		type: 'string',
		multiple: true,
		description: 'Trusted issuer public key PEM (repeatable)',
	},
	report: { type: 'string', description: 'Write the versioned verification report as JSON' },
} as const

export const distributionVerifyDefinition = {
	name: 'verify',
	description: 'Verify DSSE issuer trust, signed manifest digest, and the complete artifact set',
	args: distributionVerifyArgs,
} as const

export const distributionMarkArgs = {
	...distributionRootArgs,
	claims: { type: 'string', description: 'Private release claims JSON path' },
	'record-out': { type: 'string', description: 'Private delivery record output path' },
} as const

export const distributionMarkDefinition = {
	name: 'mark',
	description: 'Add one inert random delivery marker before artifact finalization',
	toKebab: true,
	args: distributionMarkArgs,
} as const

export const distributionCorrelateArgs = {
	...distributionRootArgs,
	'delivery-record': { type: 'string', description: 'Private delivery record JSON path' },
	report: { type: 'string', description: 'Write the correlation result as JSON' },
} as const

export const distributionCorrelateDefinition = {
	name: 'correlate',
	description: 'Compare an inert delivery marker with one private delivery record',
	toKebab: true,
	args: distributionCorrelateArgs,
} as const

export const distributionSubCommands = new Map<string, SubCommandable>([
	[
		'create',
		lazy(
			() => import('./commands/distribution').then((module) => module.distributionCreateCommand),
			distributionCreateDefinition,
		),
	],
	[
		'inspect',
		lazy(
			() => import('./commands/distribution').then((module) => module.distributionInspectCommand),
			distributionInspectDefinition,
		),
	],
	[
		'verify',
		lazy(
			() => import('./commands/distribution').then((module) => module.distributionVerifyCommand),
			distributionVerifyDefinition,
		),
	],
	[
		'mark',
		lazy(
			() => import('./commands/distribution').then((module) => module.distributionMarkCommand),
			distributionMarkDefinition,
		),
	],
	[
		'correlate',
		lazy(
			() => import('./commands/distribution').then((module) => module.distributionCorrelateCommand),
			distributionCorrelateDefinition,
		),
	],
])

export const distributionCommandDefinition = {
	name: 'distribution',
	description: 'Create, inspect, verify, and correlate static application distributions',
	args: distributionRootArgs,
	subCommands: distributionSubCommands,
} as const

export const publishCommandArgs = {
	access: { type: 'string', description: 'npm publish --access value', default: 'public' },
	'dry-run': { type: 'boolean', description: 'Plan publish without executing', default: false },
	debug: {
		type: 'boolean',
		description: 'Print npm args/env keys before running publish',
		default: false,
	},
	webhook: {
		type: 'boolean',
		description: 'Submit a market notification even if this exact npm release already exists',
		default: false,
	},
	'market-url': {
		type: 'string',
		description: 'Market HTTP(S) origin (defaults to https://market.pluxel.dev)',
	},
	'skip-version-check': {
		type: 'boolean',
		description: 'Skip checking if version already published',
		default: false,
	},
} as const

export const publishCommandDefinition = {
	name: 'publish',
	description: 'Publish current package to npm and notify market',
	toKebab: true,
	args: publishCommandArgs,
} as const

const sourceRegistryArgs = {
	registry: {
		type: 'string',
		description: 'Machine-local checkout registry (auto-detected by default)',
	},
} as const

export const sourceWorkspaceArgs = {
	...sourceRegistryArgs,
	root: { type: 'string', description: 'Consumer workspace root', default: '.' },
	config: {
		type: 'string',
		description: 'Semantic source declaration',
		default: 'pluxel.sources.jsonc',
	},
} as const

export const sourceBuildArgs = {
	...sourceWorkspaceArgs,
	package: {
		type: 'string',
		multiple: true,
		description: 'Only build this selected source package artifact (repeatable)',
	},
	force: {
		type: 'boolean',
		description: 'Ignore an upstream Vite+ build cache hit',
		default: false,
	},
} as const

export const sourceRegisterArgs = {
	...sourceRegistryArgs,
	checkout: { type: 'positional', description: 'Source checkout root', default: '.' },
	repository: {
		type: 'string',
		description: 'Repository URL (auto-detected from package.json or Git origin)',
	},
} as const

export const sourceListDefinition = {
	name: 'list',
	description: 'List registered and automatically discovered source checkouts',
	toKebab: true,
	args: sourceRegistryArgs,
} as const

export const sourceUnregisterDefinition = {
	name: 'unregister',
	description: 'Remove a checkout registration without deleting its files',
	toKebab: true,
	args: {
		...sourceRegistryArgs,
		repository: { type: 'positional', required: true, description: 'Repository URL to unregister' },
	},
} as const

export const sourceRegisterDefinition = {
	name: 'register',
	description: 'Register or move a source checkout on this machine',
	toKebab: true,
	args: sourceRegisterArgs,
} as const

export const sourceDoctorDefinition = {
	name: 'doctor',
	description:
		'Verify packages actually installed from bound Git worktrees or committed CI archives',
	toKebab: true,
	args: sourceWorkspaceArgs,
} as const

export const sourceBuildDefinition = {
	name: 'build',
	description: 'Build only required source artifacts for this workspace',
	toKebab: true,
	args: sourceBuildArgs,
} as const

export const sourceCommitDefinition = {
	name: 'commit',
	description:
		'Build and export bound Git packages, then commit the application and its CI archives',
	toKebab: true,
	args: {
		...sourceRegistryArgs,
		root: sourceWorkspaceArgs.root,
		message: { type: 'string', short: 'm', required: true, description: 'Git commit message' },
		all: {
			type: 'boolean',
			default: false,
			description: 'Also stage new, modified and deleted application files',
		},
	},
} as const

export const sourceInstallDefinition = {
	name: 'install',
	description: 'Install and build source checkouts, then install the consumer overlay',
	toKebab: true,
	args: {
		...sourceWorkspaceArgs,
		checkout: {
			type: 'string',
			description:
				'Explicitly bind this application to a different Git worktree for its repository',
		},
		build: {
			type: 'boolean',
			description: 'Build required source artifacts before installing the consumer',
			default: true,
			negatable: true,
		},
		'frozen-lockfile': {
			type: 'boolean',
			description: 'Fail instead of updating any source or consumer lockfile',
			default: false,
		},
	},
} as const

export const sourceSubCommands = new Map<string, SubCommandable>([
	[
		'commit',
		lazy(
			() => import('./commands/source').then((module) => module.sourceCommitCommand),
			sourceCommitDefinition,
		),
	],
	[
		'list',
		lazy(
			() => import('./commands/source').then((module) => module.sourceListCommand),
			sourceListDefinition,
		),
	],
	[
		'unregister',
		lazy(
			() => import('./commands/source').then((module) => module.sourceUnregisterCommand),
			sourceUnregisterDefinition,
		),
	],
	[
		'register',
		lazy(
			() => import('./commands/source').then((module) => module.sourceRegisterCommand),
			sourceRegisterDefinition,
		),
	],
	[
		'doctor',
		lazy(
			() => import('./commands/source').then((module) => module.sourceDoctorCommand),
			sourceDoctorDefinition,
		),
	],
	[
		'build',
		lazy(
			() => import('./commands/source').then((module) => module.sourceBuildCommand),
			sourceBuildDefinition,
		),
	],
	[
		'install',
		lazy(
			() => import('./commands/source').then((module) => module.sourceInstallCommand),
			sourceInstallDefinition,
		),
	],
])

export const sourceCommandDefinition = {
	name: 'source',
	description: 'Use registered source checkouts without committing machine-local paths',
	toKebab: true,
	args: sourceWorkspaceArgs,
	subCommands: sourceSubCommands,
} as const

export const workspaceRootArgs = {
	root: { type: 'string', description: 'Workspace root', default: '.' },
} as const

export const workspacePatternArgs = {
	...workspaceRootArgs,
	pattern: { type: 'positional', description: 'Workspace pattern or folder to mutate' },
} as const

export const workspacePullArgs = {
	...workspaceRootArgs,
	repo: { type: 'positional', description: 'Git URL to clone' },
	dir: {
		type: 'string',
		description: 'Destination base dir for pull (relative to root)',
		default: 'packages',
	},
	name: { type: 'string', description: 'Folder name for pull (auto from repo name by default)' },
	ref: { type: 'string', description: 'Git ref/branch for pull' },
	force: { type: 'boolean', description: 'Overwrite existing folder for pull', default: false },
} as const

export const workspaceScanArgs = {
	...workspaceRootArgs,
	base: { type: 'positional', description: 'Base directory to scan (relative to root)' },
} as const

export const workspacePromptDefinition = {
	name: 'prompt',
	description: 'Interactive workspace toggler',
	toKebab: true,
	args: workspaceRootArgs,
} as const

export const workspaceListDefinition = {
	name: 'list',
	description: 'List active workspace patterns and detected packages',
	toKebab: true,
	args: workspaceRootArgs,
} as const

export const workspaceAddDefinition = {
	name: 'add',
	description: 'Add/enable a workspace pattern',
	toKebab: true,
	args: workspacePatternArgs,
} as const

export const workspaceRemoveDefinition = {
	name: 'remove',
	description: 'Remove/disable a workspace pattern',
	toKebab: true,
	args: workspacePatternArgs,
} as const

export const workspacePullDefinition = {
	name: 'pull',
	description: 'Clone a repository and add it to workspace patterns',
	toKebab: true,
	args: workspacePullArgs,
} as const

export const workspaceScanDefinition = {
	name: 'scan',
	description: 'Scan directories and refresh workspace candidate cache',
	toKebab: true,
	args: workspaceScanArgs,
} as const

export const workspaceDoctorDefinition = {
	name: 'doctor',
	description: 'Validate shared Pluxel workspace and source-bootstrap policy',
	toKebab: true,
	args: workspaceRootArgs,
} as const

export const workspaceSyncDefinition = {
	name: 'sync',
	description: 'Sync external dependencies through pncat using this CLI dependency policy',
	args: {
		...workspaceRootArgs,
		check: {
			type: 'boolean',
			default: false,
			description: 'Report dependency drift without writing files',
		},
	},
} as const

export const workspaceSetupDefinition = {
	name: 'setup',
	description: 'Materialize development docs and skill from this CLI',
	args: workspaceRootArgs,
} as const

export const workspaceSubCommands = new Map<string, SubCommandable>([
	[
		'sync',
		lazy(
			() => import('./commands/workspace').then((m) => m.workspaceSyncCommand),
			workspaceSyncDefinition,
		),
	],
	[
		'setup',
		lazy(
			() => import('./commands/workspace').then((m) => m.workspaceSetupCommand),
			workspaceSetupDefinition,
		),
	],
	[
		'prompt',
		lazy(
			() => import('./commands/workspace').then((module) => module.workspacePromptCommand),
			workspacePromptDefinition,
		),
	],
	[
		'list',
		lazy(
			() => import('./commands/workspace').then((module) => module.workspaceListCommand),
			workspaceListDefinition,
		),
	],
	[
		'add',
		lazy(
			() => import('./commands/workspace').then((module) => module.workspaceAddCommand),
			workspaceAddDefinition,
		),
	],
	[
		'remove',
		lazy(
			() => import('./commands/workspace').then((module) => module.workspaceRemoveCommand),
			workspaceRemoveDefinition,
		),
	],
	[
		'pull',
		lazy(
			() => import('./commands/workspace').then((module) => module.workspacePullCommand),
			workspacePullDefinition,
		),
	],
	[
		'scan',
		lazy(
			() => import('./commands/workspace').then((module) => module.workspaceScanCommand),
			workspaceScanDefinition,
		),
	],
	[
		'doctor',
		lazy(
			() => import('./commands/workspace').then((module) => module.workspaceDoctorCommand),
			workspaceDoctorDefinition,
		),
	],
])

export const workspaceCommandDefinition = {
	name: 'workspace',
	description: 'Manage and diagnose workspaces',
	toKebab: true,
	args: workspaceRootArgs,
	subCommands: workspaceSubCommands,
} as const

export const devStatusDefinition = {
	name: 'show-dev-status',
	description: 'List matching development console instances and their application state',
	args: devCommonArgs,
} as const

const configApplicationArgs = {
	root: { type: 'string', default: '.', description: 'Deployment project root' },
	application: { type: 'string', description: 'Precompiled ESM application' },
	env: {
		type: 'boolean',
		default: true,
		negatable: true,
		description: 'Inherit process environment when resolving application bindings',
	},
	'env-file': { type: 'string', description: 'Overlay environment values from a file' },
} as const

const configFileArg = {
	type: 'string',
	default: 'pluxel.yaml',
	description: 'YAML deployment file',
} as const
const configNodeArg = {
	type: 'string',
	required: true,
	description: 'Canonical Plugin node reference',
} as const

export const configValidateDefinition = {
	name: 'validate-config',
	description: 'Validate an offline deployment file and report unverified plugin inputs',
	args: {
		...configApplicationArgs,
		file: configFileArg,
		strict: { type: 'boolean', description: 'Fail if any result is unverified' },
		format: {
			type: 'enum',
			default: 'json',
			choices: ['json', 'text'],
			description: 'Diagnostic output format',
		},
	},
} as const

export const configEffectiveDefinition = {
	name: 'show-effective-config',
	description: 'Show a Plugin node’s merged inputs, source paths and shadowed values',
	args: {
		...configApplicationArgs,
		application: { ...configApplicationArgs.application, required: true },
		file: configFileArg,
		node: configNodeArg,
	},
} as const

export const configSchemaDefinition = {
	name: 'show-config-schema',
	description: 'Print the Plugin node’s JSON input schema for an IDE',
	args: {
		...configApplicationArgs,
		application: { ...configApplicationArgs.application, required: true },
		node: configNodeArg,
	},
} as const

const agentCommands = new Map<string, SubCommandable>([
	[
		findPluginSourcesDefinition.name,
		lazy(
			() => import('./commands/plugins').then((module) => module.findPluginSourcesCommand),
			findPluginSourcesDefinition,
		),
	],
	[
		resolveImportDefinition.name,
		lazy(
			() => import('./commands/source-resolve').then((module) => module.resolveImportCommand),
			resolveImportDefinition,
		),
	],
	[
		listPackagesDefinition.name,
		lazy(
			() => import('./commands/source-resolve').then((module) => module.listPackagesCommand),
			listPackagesDefinition,
		),
	],
	[
		configValidateDefinition.name,
		lazy(
			() => import('./commands/config').then((module) => module.validateCommand),
			configValidateDefinition,
		),
	],
	[
		configEffectiveDefinition.name,
		lazy(
			() => import('./commands/config').then((module) => module.configEffectiveCommand),
			configEffectiveDefinition,
		),
	],
	[
		configSchemaDefinition.name,
		lazy(
			() => import('./commands/config').then((module) => module.configSchemaCommand),
			configSchemaDefinition,
		),
	],
	[
		devStatusDefinition.name,
		lazy(
			() => (ctx) => import('./commands/dev').then((module) => module.devStatusCommand.run!(ctx)),
			devStatusDefinition,
		),
	],
	...agentHostCommands,
])

export const agentCommandDefinition = {
	name: 'agent',
	description: 'Discover plugin source, inspect deployment files and operate a selected Host',
	subCommands: agentCommands,
	rendering: {
		usage: async () =>
			[
				'USAGE:',
				'  pluxel agent <command> [arguments]',
				'',
				...Array.from(
					agentCommands,
					([name, command]) => `  ${name.padEnd(22)}${command.description}`,
				),
				'',
				'Run pluxel agent <command> --help for arguments and options.',
				'For multi-step tasks, write a Node script that imports @pluxel/agent-sdk.',
				'For code executed inside a Host, import the Script type from @pluxel/agent-sdk/host.',
			].join('\n'),
	},
} as const
