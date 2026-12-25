declare module '*.css'

declare module 'modern-monaco/lsp/typescript/setup' {
	export function setup(...args: unknown[]): Promise<void>
	export function transpileTypeScript(source: string): Promise<string | undefined>
}
