import { visitorKeys } from 'oxc-parser'
import { isNodeLike, readIdentifier, type AstNode, type EstreeNode } from '../compiler/ast'

export function unwrapExpr(node: AstNode | undefined): AstNode | undefined {
	let current = node
	while (
		current &&
		(current.type === 'ParenthesizedExpression' ||
			current.type === 'TSAsExpression' ||
			current.type === 'TSSatisfiesExpression' ||
			current.type === 'TSNonNullExpression' ||
			current.type === 'TSTypeAssertion')
	) {
		current = current.expression as AstNode | undefined
	}
	return current
}

export function lineAndColumn(code: string, offset: number): { line: number; col: number } {
	let line = 1
	let lastNewline = -1
	for (let i = 0; i < offset && i < code.length; i++) {
		if (code.charCodeAt(i) === 10) {
			line++
			lastNewline = i
		}
	}
	return { line, col: offset - lastNewline }
}

export function readMutatedRootIdentifier(expr: AstNode | undefined): string | undefined {
	if (!expr) return undefined
	if (expr.type === 'AssignmentExpression') {
		let left = unwrapExpr(expr.left as AstNode | undefined)
		while (left?.type === 'MemberExpression') {
			left = unwrapExpr(left.object as AstNode | undefined)
		}
		return left?.type === 'Identifier' ? readIdentifier(left) : undefined
	}
	if (expr.type === 'CallExpression') {
		const callee = unwrapExpr(expr.callee as AstNode | undefined)
		if (callee?.type === 'MemberExpression') {
			let obj = unwrapExpr(callee.object as AstNode | undefined)
			while (obj?.type === 'MemberExpression') {
				obj = unwrapExpr(obj.object as AstNode | undefined)
			}
			return obj?.type === 'Identifier' ? readIdentifier(obj) : undefined
		}
	}
	return undefined
}

export function collectPatternIdentifiers(node: AstNode | undefined, out: Set<string>): void {
	if (!node) return
	switch (node.type) {
		case 'Identifier': {
			const name = readIdentifier(node)
			if (name) out.add(name)
			return
		}
		case 'AssignmentPattern':
			collectPatternIdentifiers(node.left as AstNode | undefined, out)
			return
		case 'RestElement':
			collectPatternIdentifiers(node.argument as AstNode | undefined, out)
			return
		case 'ArrayPattern':
			for (const el of (node.elements as (AstNode | null)[] | undefined) ?? []) {
				if (el) collectPatternIdentifiers(el, out)
			}
			return
		case 'ObjectPattern':
			for (const prop of (node.properties as AstNode[] | undefined) ?? []) {
				if (prop.type === 'RestElement') {
					collectPatternIdentifiers(prop.argument as AstNode | undefined, out)
				} else {
					collectPatternIdentifiers(prop.value as AstNode | undefined, out)
				}
			}
			return
	}
}

export function collectStatementDefinedNames(
	stmt: EstreeNode,
	out: Set<string>,
	includeExports = false,
): void {
	const node = stmt as unknown as AstNode
	if (node.type === 'VariableDeclaration') {
		for (const decl of (node.declarations as AstNode[] | undefined) ?? []) {
			collectPatternIdentifiers(decl.id as AstNode | undefined, out)
		}
		return
	}
	if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
		const name = readIdentifier(node.id as AstNode | undefined)
		if (name) out.add(name)
		return
	}
	if (includeExports && node.type === 'ExportNamedDeclaration' && node.declaration) {
		collectStatementDefinedNames(node.declaration as unknown as EstreeNode, out, false)
	}
}

/** Scope-aware free-variable collector that respects function params, block bindings, catch clauses, and loops. */
export function collectFreeIdentifiers(
	root: EstreeNode,
	out: Set<string>,
	initialBound: ReadonlySet<string> = new Set(),
): void {
	const walk = (node: EstreeNode, bound: ReadonlySet<string>): void => {
		switch (node.type) {
			case 'Identifier': {
				const name = readIdentifier(node)
				if (name && !bound.has(name)) out.add(name)
				return
			}
			case 'Property':
				if (node.computed === true && isNodeLike(node.key)) walk(node.key, bound)
				if (isNodeLike(node.value)) walk(node.value, bound)
				return
			case 'MemberExpression':
				if (isNodeLike(node.object)) walk(node.object, bound)
				if (node.computed === true && isNodeLike(node.property)) walk(node.property, bound)
				return
			case 'MethodDefinition':
			case 'PropertyDefinition':
			case 'AccessorProperty':
				if (node.computed === true && isNodeLike(node.key)) walk(node.key, bound)
				if (isNodeLike(node.value)) walk(node.value, bound)
				return
			case 'FunctionDeclaration':
			case 'FunctionExpression':
			case 'ArrowFunctionExpression': {
				const fn = node as unknown as AstNode
				const next = new Set(bound)
				const id = readIdentifier(fn.id as AstNode | undefined)
				if (id) next.add(id)
				for (const param of (fn.params as AstNode[] | undefined) ?? []) {
					// Default parameter values may reference outer identifiers before parameter binding
					collectPatternDefaults(param, out, next)
					collectPatternIdentifiers(param, next)
				}
				const body = fn.body as EstreeNode | undefined
				if (body) walk(body, next)
				return
			}
			case 'BlockStatement': {
				const next = new Set(bound)
				const stmts = ((node as unknown as AstNode).body as EstreeNode[] | undefined) ?? []
				for (const child of stmts) collectStatementDefinedNames(child, next)
				for (const child of stmts) walk(child, next)
				return
			}
			case 'CatchClause': {
				const clause = node as unknown as AstNode
				const next = new Set(bound)
				if (clause.param) collectPatternIdentifiers(clause.param as AstNode, next)
				if (clause.body && isNodeLike(clause.body)) walk(clause.body, next)
				return
			}
			case 'ForStatement':
			case 'ForInStatement':
			case 'ForOfStatement': {
				const loop = node as unknown as AstNode
				const next = new Set(bound)
				const decl = (loop.init ?? loop.left) as AstNode | undefined
				if (decl?.type === 'VariableDeclaration') {
					collectStatementDefinedNames(decl as unknown as EstreeNode, next)
				}
				const keys = visitorKeys[node.type]
				if (keys) {
					for (const key of keys) {
						const value = node[key]
						if (isNodeLike(value)) walk(value, next)
					}
				}
				return
			}
			case 'ClassDeclaration':
			case 'ClassExpression': {
				const cls = node as unknown as AstNode
				if (cls.superClass && isNodeLike(cls.superClass)) walk(cls.superClass, bound)
				const next = new Set(bound)
				const id = readIdentifier(cls.id as AstNode | undefined)
				if (id) next.add(id)
				if (cls.body && isNodeLike(cls.body)) walk(cls.body, next)
				return
			}
			case 'VariableDeclarator': {
				const decl = node as unknown as AstNode
				if (decl.init && isNodeLike(decl.init)) walk(decl.init, bound)
				return
			}
			case 'LabeledStatement':
				if (isNodeLike(node.body)) walk(node.body, bound)
				return
			case 'BreakStatement':
			case 'ContinueStatement':
				return
		}
		const keys = visitorKeys[node.type]
		if (!keys) return
		for (const key of keys) {
			const value = node[key]
			if (Array.isArray(value)) {
				for (const item of value) {
					if (isNodeLike(item)) walk(item, bound)
				}
			} else if (isNodeLike(value)) {
				walk(value, bound)
			}
		}
	}

	const collectPatternDefaults = (
		pattern: AstNode | undefined,
		targetOut: Set<string>,
		bound: ReadonlySet<string>,
	): void => {
		if (!pattern) return
		switch (pattern.type) {
			case 'AssignmentPattern':
				if (pattern.right && isNodeLike(pattern.right)) {
					collectFreeIdentifiers(pattern.right as EstreeNode, targetOut, bound)
				}
				collectPatternDefaults(pattern.left as AstNode | undefined, targetOut, bound)
				return
			case 'RestElement':
				collectPatternDefaults(pattern.argument as AstNode | undefined, targetOut, bound)
				return
			case 'ArrayPattern':
				for (const el of (pattern.elements as (AstNode | null)[] | undefined) ?? []) {
					if (el) collectPatternDefaults(el, targetOut, bound)
				}
				return
			case 'ObjectPattern':
				for (const prop of (pattern.properties as AstNode[] | undefined) ?? []) {
					if (prop.type === 'RestElement') {
						collectPatternDefaults(prop.argument as AstNode | undefined, targetOut, bound)
					} else {
						if (prop.computed === true && isNodeLike(prop.key)) {
							collectFreeIdentifiers(prop.key as EstreeNode, targetOut, bound)
						}
						collectPatternDefaults(prop.value as AstNode | undefined, targetOut, bound)
					}
				}
				return
		}
	}

	walk(root, initialBound)
}
