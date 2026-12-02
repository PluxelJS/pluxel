#!/usr/bin/env node
import { cli, define, lazy, type SubCommandable } from 'gunshi'
import pkg from '../package.json'
import { renderCliHeader } from './render-header'
import {
	buildCommandDefinition,
	configCommandDefinition,
	databaseCommandDefinition,
	devCommandDefinition,
	distributionCommandDefinition,
	docsCommandDefinition,
	i18nCommandDefinition,
	newCommandDefinition,
	publishCommandDefinition,
	sourceCommandDefinition,
	workspaceCommandDefinition,
} from './command-manifest'
import { vaultCommandDefinition } from './vault-manifest'
import {
	scriptCommand,
	normalizeDevArgs,
	isControlCommandPath,
	printCommandFailure,
} from '@pluxel/agent-sdk/internal/cli'

const commands = new Map<string, SubCommandable>([
	['script', scriptCommand],
	['config', define(configCommandDefinition)],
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
		const nextArgv = argv.length === 0 ? ['--help'] : argv
		await cli(normalizeDevArgs(nextArgv), rootCommand, {
			name: pkg.name ?? 'pluxel',
			version: pkg.version,
			renderHeader: renderCliHeader,
			subCommands: commands,
			onBeforeCommand(ctx) {
				// Run before Gunshi's global decorator renders validation errors on stdout.
				if (
					isControlCommandPath(ctx.commandPath, ctx.validationError) &&
					!ctx.values.help &&
					!ctx.values.version &&
					ctx.validationError
				)
					throw ctx.validationError
			},
			async onErrorCommand(ctx, error) {
				if (
					!isControlCommandPath(ctx.commandPath, ctx.validationError) ||
					ctx.values.help ||
					ctx.values.version
				)
					return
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
