import { relative, resolve, sep } from 'node:path'
import { define } from 'gunshi'
import { listPackagesDefinition, resolveImportDefinition } from '../command-manifest'

function displayPath(root: string, file: string): string {
	const rel = relative(root, file)
	if (!rel) return '.'
	return rel.startsWith(`..${sep}`) || rel === '..' ? file : rel
}

function formatRequestLabel(request: {
	readonly specifier: string
	readonly symbol?: string
}): string {
	return request.symbol ? `${request.specifier}#${request.symbol}` : request.specifier
}

export const resolveImportCommand = define({
	...resolveImportDefinition,
	async run(ctx) {
		if (ctx.explicit.root && !ctx.values.root) throw new Error('--root requires a directory')
		if (ctx.explicit.from && !ctx.values.from) throw new Error('--from requires a file path')
		if (ctx.explicit.symbol && !ctx.values.symbol)
			throw new Error('--symbol requires a symbol name')

		const { resolveImports } = await import('@pluxel/agent-sdk')
		const rawSpecifiers = [...(ctx.values.specifiers ?? []), ...ctx.rest]
		if (rawSpecifiers.length === 0) {
			throw new Error(
				'Pass at least one import specifier (e.g. @scope/pkg/subpath or @scope/pkg#Symbol)',
			)
		}
		const explicitSymbol = ctx.values.symbol
		if (explicitSymbol && rawSpecifiers.length > 1) {
			throw new Error(
				'--symbol can only be combined with a single specifier; use specifier#Symbol for batches',
			)
		}

		const requests = rawSpecifiers.map((item) => {
			if (explicitSymbol) {
				if (item.includes('#', 1)) {
					throw new Error(`Do not combine --symbol with #Symbol shorthand: ${item}`)
				}
				return { specifier: item, symbol: explicitSymbol }
			}
			return item
		})

		const root = resolve(ctx.values.root ?? process.cwd())
		const results = await resolveImports(requests, {
			root,
			from: ctx.values.from,
			includeExports: ctx.values.exports === true,
		})

		let hasMissing = false
		for (const item of results) {
			if (item.status === 'not-found' || item.symbol?.status === 'not-found') {
				hasMissing = true
			}
		}

		if (ctx.values.json) {
			ctx.log(JSON.stringify(results, null, 2))
			if (hasMissing) process.exitCode = 1
			return
		}

		for (const item of results) {
			const label = formatRequestLabel(item.request)
			if (item.status === 'not-found') {
				ctx.log(`NOT FOUND  ${label}  (${item.reason})`)
				continue
			}

			const entryPath = displayPath(root, item.file)
			if (item.symbol) {
				if (item.symbol.status === 'found') {
					const loc = item.symbol.declaration
					const declPath = `${displayPath(root, loc.file)}:${loc.start.line}:${loc.start.column}`
					const typeTag =
						item.symbol.isType && item.symbol.kind !== 'type' && item.symbol.kind !== 'interface'
							? ' type'
							: ''
					const viaText =
						item.symbol.via.length > 0
							? `  via ${item.symbol.via.map((f) => displayPath(root, f)).join(' -> ')}`
							: ''
					ctx.log(`${label} -> ${declPath}  ${item.symbol.kind}${typeTag}${viaText}`)
				} else {
					ctx.log(`NOT FOUND  ${label} -> ${entryPath}  (${item.symbol.reason})`)
				}
			} else {
				const pkgNote = item.packageName ? `  (${item.packageName})` : ''
				ctx.log(`${label} -> ${entryPath}${pkgNote}`)
			}

			if (item.exports) {
				for (const entry of item.exports.entries) {
					const loc = `${displayPath(root, entry.location.file)}:${entry.location.start.line}:${entry.location.start.column}`
					const typeTag =
						entry.isType && entry.kind !== 'type' && entry.kind !== 'interface' ? ' [type]' : ''
					const sourceNote = entry.source ? `  from ${entry.source}` : ''
					ctx.log(`  ${entry.kind.padEnd(10)} ${entry.name}${typeTag}  ${loc}${sourceNote}`)
				}
				for (const gap of item.exports.gaps) {
					ctx.log(`  [gap] ${gap.message}`)
				}
			}
		}

		if (hasMissing) process.exitCode = 1
	},
})

export const listPackagesCommand = define({
	...listPackagesDefinition,
	async run(ctx) {
		if (ctx.explicit.root && !ctx.values.root) throw new Error('--root requires a directory')
		const { listWorkspacePackages } = await import('@pluxel/agent-sdk')
		const root = resolve(ctx.values.root ?? process.cwd())
		const packages = await listWorkspacePackages({
			root,
			filter: ctx.values.filter,
			pluginsOnly: ctx.values.plugins === true,
		})

		if (ctx.values.json) {
			ctx.log(JSON.stringify(packages, null, 2))
			return
		}

		if (packages.length === 0) {
			ctx.log('No matching workspace packages found.')
			return
		}

		const rows = packages.map((pkg) => {
			const subpaths = pkg.exports.filter((key) => key !== './package.json' && key !== './control')
			return {
				name: pkg.name ?? '(unnamed)',
				dir: pkg.relativeRoot,
				subpaths,
				isPlugin: pkg.isPlugin,
			}
		})
		const nameWidth = Math.min(36, Math.max(12, ...rows.map((r) => r.name.length)))
		const dirWidth = Math.min(40, Math.max(10, ...rows.map((r) => r.dir.length)))
		for (const row of rows) {
			const exportsText = row.subpaths.length > 0 ? `  [${row.subpaths.join(', ')}]` : ''
			const pluginTag = row.isPlugin ? '  (plugin)' : ''
			ctx.log(
				`${row.name.padEnd(nameWidth)}  ${row.dir.padEnd(dirWidth)}${exportsText}${pluginTag}`,
			)
		}
	},
})
