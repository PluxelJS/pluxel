import type { NodeKey, Token } from './indexes'

const showHandle = (value: unknown): string => {
	if (typeof value === 'string') return value
	if (typeof value === 'symbol') return value.description ?? '(symbol)'
	if (typeof value === 'function') return value.name || '(anonymous)'
	if (value && typeof value === 'object') {
		const ctorName = (value as { constructor?: { name?: string } }).constructor?.name
		return ctorName ? `[object ${ctorName}]` : '[object]'
	}
	return String(value)
}

export type GraphBuildIssue =
	| {
			kind: 'invalid_declaration'
			nodeKey: NodeKey
			message: string
	  }
	| {
			kind: 'token_conflict'
			token: Token
			owners: readonly NodeKey[]
	  }
	| {
			kind: 'missing_dependency'
			nodeKey: NodeKey
			token: Token
	  }
	| {
			kind: 'circular_dependency'
			chain: readonly NodeKey[]
	  }

export class GraphBuildError extends Error {
	override readonly name = 'GraphBuildError'
	readonly code = 'graph_build_failed'
	public readonly issues: readonly GraphBuildIssue[]

	constructor(issues: readonly GraphBuildIssue[]) {
		super('core graph build failed')
		this.issues = issues
		Object.setPrototypeOf(this, GraphBuildError.prototype)
	}

	public format(describe?: (key: NodeKey) => string | undefined): string {
		if (this.issues.length === 0) return 'No build issues.'
		const label = (key: NodeKey) => describe?.(key) ?? showHandle(key)
		return this.issues
			.map((issue) => {
				switch (issue.kind) {
					case 'invalid_declaration':
						return `[invalid_declaration] ${label(issue.nodeKey)} | ${issue.message}`
					case 'token_conflict':
						return `[token_conflict] ${label(issue.token)} | owners: ${issue.owners.map(label).join(', ')}`
					case 'missing_dependency':
						return `[missing_dependency] ${label(issue.nodeKey)} -> ${label(issue.token)}`
					case 'circular_dependency':
						return `[circular_dependency] ${issue.chain.map(label).join(' -> ')}`
				}
			})
			.join('\n')
	}

	public override toString(): string {
		return this.format()
	}
}
