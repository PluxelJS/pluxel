#!/usr/bin/env node
import { cli, define, lazy, type SubCommandable } from 'gunshi'
import { agentHostCommands, printCommandFailure } from '@pluxel/agent-sdk/internal/cli'
import pkg from '../package.json'
import { renderCliHeader } from './render-header'
import {
	agentCommandDefinition,
	buildCommandDefinition,
	databaseCommandDefinition,
	devCommandDefinition,
	devStatusDefinition,
	distributionCommandDefinition,
	docsCommandDefinition,
	i18nCommandDefinition,
	lintCommandDefinition,
	newCommandDefinition,
	findPluginSourcesDefinition,
	publishCommandDefinition,
	sourceCommandDefinition,
	workspaceCommandDefinition,
} from './command-manifest'
import { vaultCommandDefinition } from './vault-manifest'

const commands = new Map<string, SubCommandable>([
	[agentCommandDefinition.name, define(agentCommandDefinition)],
	['vault', define(vaultCommandDefinition)],
	[
		'cmd',
		define({ name: 'cmd', description: 'Call an exported command at a business RPC endpoint' }),
	],
	[
		'pncat',
		define({ name: 'pncat', description: 'Run the bundled pncat CLI with its native arguments' }),
	],
	[
		'dev',
		lazy(
			() => (ctx) => import('./commands/dev').then((module) => module.devCommand.run!(ctx)),
			devCommandDefinition,
		),
	],
	[
		'docs',
		lazy(
			() => import('./commands/docs').then((module) => module.docsCommand),
			docsCommandDefinition,
		),
	],
	[
		'new',
		lazy(() => import('./scaffold').then((module) => module.newCommand), newCommandDefinition),
	],
	[
		'build',
		lazy(
			() => import('./commands/build').then((module) => module.buildCommand),
			buildCommandDefinition,
		),
	],
	[
		'lint',
		lazy(
			() => import('./commands/lint').then((module) => module.lintCommand),
			lintCommandDefinition,
		),
	],
	[
		'i18n',
		lazy(
			() => import('./commands/i18n').then((module) => module.i18nCommand),
			i18nCommandDefinition,
		),
	],
	[
		'database',
		lazy(
			() => import('./commands/database').then((module) => module.databaseCommand),
			databaseCommandDefinition,
		),
	],
	[
		'distribution',
		lazy(
			() => import('./commands/distribution').then((module) => module.distributionCommand),
			distributionCommandDefinition,
		),
	],
	[
		'publish',
		lazy(
			() => import('./commands/publish').then((module) => module.publishCommand),
			publishCommandDefinition,
		),
	],
	[
		'source',
		lazy(
			() => import('./commands/source').then((module) => module.sourceCommand),
			sourceCommandDefinition,
		),
	],
	[
		'workspace',
		lazy(
			() => import('./commands/workspace').then((module) => module.workspaceCommand),
			workspaceCommandDefinition,
		),
	],
])

const rootCommand = define({
	name: pkg.name ?? 'pluxel',
	description: 'Pluxel CLI',
	args: {},
	async run() {
		// Keep root command empty; actual behavior lives in subcommands.
	},
})

function isHostAgentCommand(path: readonly string[]): boolean {
	return (
		path[0] === 'agent' &&
		(path[1] === devStatusDefinition.name || agentHostCommands.has(path[1] ?? ''))
	)
}

async function main() {
	let failureReported = false
	try {
		const argv = process.argv.slice(2)
		if (argv[0] === 'cmd') {
			const { runCommandCli } = await import('./commands/cmd')
			await runCommandCli(argv.slice(1))
			return
		}
		if (argv[0] === 'pncat') {
			const { runPncat } = await import('./commands/pncat')
			await runPncat(argv.slice(1))
			return
		}
		if (argv.length === 0 || (argv.length === 1 && argv[0] === 'agent')) argv.push('--help')
		await cli(argv, rootCommand, {
			name: pkg.name ?? 'pluxel',
			version: pkg.version,
			strict: argv[0] === 'lint' || (argv[0] === 'agent' && !isHostAgentCommand(argv)),
			renderHeader: renderCliHeader,
			subCommands: commands,
			onBeforeCommand(ctx) {
				// Run before Gunshi's global decorator renders validation errors on stdout.
				const [group, command] = ctx.commandPath
				const acceptsNoOperands =
					group === 'dev' ||
					group === 'lint' ||
					(group === 'agent' &&
						!isHostAgentCommand(ctx.commandPath) &&
						command !== findPluginSourcesDefinition.name)
				if (
					acceptsNoOperands &&
					(ctx.positionals.length > ctx.commandPath.length || ctx.rest.length > 0)
				)
					throw (
						ctx.validationError?.errors[0] ??
						new Error('Unexpected argument; check the selected command’s --help')
					)
				if (ctx.validationError && !ctx.values.help && !ctx.values.version) {
					if (isHostAgentCommand(ctx.commandPath)) throw ctx.validationError
					if (group === 'agent' || group === 'dev' || group === 'lint')
						throw ctx.validationError.errors[0]
				}
			},
			async onErrorCommand(ctx, error) {
				if (!isHostAgentCommand(ctx.commandPath) || ctx.values.help || ctx.values.version) return
				await printCommandFailure(ctx.log, error, error === ctx.validationError)
				failureReported = true
			},
		})
	} catch (error) {
		if (failureReported) return
		const msg = error instanceof Error ? error.message : String(error)
		process.stderr.write(`${msg}\n`)
		process.exitCode = 1
	}
}

await main()
