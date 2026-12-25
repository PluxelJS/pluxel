import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { parsePluginDefinitionAddress } from '@pluxel/core'
import { dirname, resolve } from 'pathe'
import { parseStandaloneWithLang } from '../../src/compiler/ast'
import type { createWorkbenchSemanticLowering } from '../../src/workbench/semantic-lowering'

const testRequire = createRequire(import.meta.url)
const reactExportNames = Object.keys(testRequire('react')).filter((name) => name !== 'default')

export const owner = parsePluginDefinitionAddress({
	entry: { kind: 'package-root', packageName: '@example/semantic-plugin' },
	exportName: 'SemanticPlugin',
})

export function packageFiles(name: string, version: string, exports: readonly string[]) {
	const packageExports = Object.fromEntries(
		exports.map((subpath) => [subpath, subpath === '.' ? './index.js' : `${subpath}.js`]),
	)
	return {
		[`node_modules/${name}/package.json`]: JSON.stringify({
			name,
			version,
			type: 'module',
			exports: packageExports,
		}),
		...Object.fromEntries(
			exports.map((subpath) => [
				`node_modules/${name}/${subpath === '.' ? 'index.js' : `${subpath.slice(2)}.js`}`,
				'export {}\n',
			]),
		),
	}
}

export function fixtureFiles(): Record<string, string> {
	return {
		'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
		'package.json': JSON.stringify({
			name: '@example/semantic-plugin',
			type: 'module',
			devDependencies: {
				'@mantine/core': '9.7.4',
				'@mantine/hooks': '9.7.4',
				'@pluxel/workbench': '0.1.0',
				react: '19.3.0',
				'react-dom': '19.3.0',
			},
		}),
		'tsconfig.json': JSON.stringify({
			compilerOptions: {
				allowJs: true,
				allowImportingTsExtensions: true,
				declaration: true,
				jsx: 'react-jsx',
				lib: ['ES2024', 'DOM', 'DOM.Iterable'],
				module: 'ESNext',
				moduleResolution: 'Bundler',
				rewriteRelativeImportExtensions: true,
				strict: false,
				target: 'ES2022',
			},
			include: ['src', '.pluxel/workbench-generated'],
		}),
		'src/settings.tsx': 'export default function Settings() { return null }\n',
		'src/picker.tsx': 'export default function Picker() { return null }\n',
		'src/tool.tsx': 'export default function Tool() { return null }\n',
		...packageFiles('react', '19.3.0', ['.', './jsx-runtime', './jsx-dev-runtime']),
		...packageFiles('react-dom', '19.3.0', ['.', './client']),
		// Shared export analysis also visits the toolchain's real Bridge implementation.
		'node_modules/react/index.js': reactExportNames
			.map((name) => `export const ${name} = 'must-not-bundle-react-${name}'`)
			.join('\n'),
		'node_modules/react/index.d.ts': reactExportNames
			.map((name) => `export declare const ${name}: string`)
			.join('\n'),
		...packageFiles('@mantine/core', '9.7.4', ['.']),
		...packageFiles('@mantine/hooks', '9.7.4', ['.']),
		...packageFiles('@pluxel/core', '1.1.0', ['.']),
		'node_modules/@pluxel/core/index.js': `
export class BasePlugin {}
export function Plugin() { return () => {} }
export function definePluginRef() { return { definitionAddress: () => ({}) } }
export function defineServiceRef() { throw new Error('Service ref was not lowered') }
`,
		'node_modules/@pluxel/core/index.d.ts': `
declare const serviceRef: unique symbol
export declare class BasePlugin {}
export declare function Plugin(options?: unknown): ClassDecorator
export interface PluginRef<T = unknown> { definitionAddress(): unknown; readonly __type?: T }
export declare function definePluginRef<T>(): PluginRef<T>
export interface ServiceRef<T> { readonly [serviceRef]: (service: T) => T }
export declare function defineServiceRef<T>(): ServiceRef<T>
`,
		...packageFiles('@pluxel/workbench', '0.1.0', [
			'.',
			'./internal/react',
			'./client',
			'./react',
			'./mantine',
		]),
		...packageFiles('capnweb', '0.4.0', ['.']),
		'node_modules/capnweb/index.d.ts': `
export interface RpcTarget extends Disposable {}
`,
		'node_modules/@pluxel/workbench/index.js': `
export class Workbench { static access = 'owner' }
export const workbench = Object.freeze({
	view: (value) => value,
	stateView: (value) => value,
	content: (value) => value,
	attachment: (value) => Object.assign(value, { place: (placement) => ({ placement }) }),
	data: (schema) => ({ schema }),
	action: (value) => value,
	define: (options) => Object.freeze(options.entries),
})
`,
		'node_modules/@pluxel/workbench/index.d.ts': `
export declare class Workbench {
	static readonly access: 'owner'
	publish<Definition>(definition: Definition, bindings?: unknown): { link(key: keyof Definition, params?: Record<string, string>): unknown }
}
declare const apiType: unique symbol
declare const consumerApiType: unique symbol
declare const stateType: unique symbol
declare const owner: unique symbol
export type Owned<Entry = unknown> = Entry & { readonly [owner]: true }
export type Definition<Entries> = { readonly [K in keyof Entries]: Owned<Entries[K]> }
type DescriptorBrand<Api, ConsumerApi = never> = Readonly<{
	[apiType]: (value: Api) => Api
	[consumerApiType]: (value: ConsumerApi) => ConsumerApi
}>
export type Entry<Api> = Readonly<{ renderer: string }> & DescriptorBrand<Api>
export type View<Api, State = never> = Entry<Api> & Readonly<{ [stateType]: (value: State) => State }>
export type Attachment<Api, ConsumerApi = never> = Entry<Api> &
	DescriptorBrand<Api, ConsumerApi> & { place(placement: unknown): unknown }
export type WorkbenchRenderableDescriptor = Readonly<{ renderer: string }>
export type WorkbenchDescriptorApi<Descriptor> = Descriptor extends Readonly<{
	[apiType]: (value: infer Api) => unknown
}> ? Api : never
export type WorkbenchDescriptorConsumerApi<Descriptor> = Descriptor extends Readonly<{
	[consumerApiType]: (value: infer Api) => unknown
}> ? Api : never
export type WorkbenchDescriptorState<Descriptor> = Descriptor extends Readonly<{
	[stateType]: (value: infer State) => unknown
}> ? State : never
export declare const workbench: {
	view<Api>(value: Readonly<{ renderer: string }> & Record<string, unknown>): View<Api, never>
	stateView<State, Api = never>(value: Readonly<{ renderer: string }> & Record<string, unknown>): View<Api, State>
	content(value: Record<string, unknown>): unknown
	attachment<Api, ConsumerApi = never>(
		value: Readonly<{ renderer: string }> & Record<string, unknown>,
	): Attachment<Api, ConsumerApi>
	data(schema: unknown): unknown
	action(value: Record<string, unknown>): unknown
	define<const Entries extends Record<string, unknown>>(
		options: {
			owner: { definitionAddress(): unknown }
			moduleUrl: string
			entries: Entries & { [K in keyof Entries]: Entries[K] extends Owned ? never : Entries[K] }
		},
	): Definition<Entries>
}
`,
		'node_modules/@pluxel/workbench/react.js': `
export function createWorkbenchRenderer() {
	return Object.freeze({
		render: (Component) => Component,
		useWorkbench: () => Object.freeze({ api: Object.freeze({}) }),
	})
}
`,
		'node_modules/@pluxel/workbench/react.d.ts': `
import type {
	WorkbenchDescriptorApi,
	WorkbenchDescriptorConsumerApi,
	WorkbenchDescriptorState,
	WorkbenchRenderableDescriptor,
} from './index.js'
type WorkbenchHookValue<Descriptor> = [WorkbenchDescriptorConsumerApi<Descriptor>] extends [never]
	? { api: WorkbenchDescriptorApi<Descriptor> } &
		([WorkbenchDescriptorState<Descriptor>] extends [never] ? {} : {
			store: { get(): WorkbenchDescriptorState<Descriptor> }
		})
	: {
		api: WorkbenchDescriptorApi<Descriptor>
		provider: WorkbenchDescriptorApi<Descriptor>
		consumer: WorkbenchDescriptorConsumerApi<Descriptor>
	}
export declare function createWorkbenchRenderer<Descriptor extends WorkbenchRenderableDescriptor>(
	descriptor: Descriptor,
): {
	render<Component>(component: Component): Component
	useWorkbench(): WorkbenchHookValue<Descriptor>
}
`,
		'node_modules/@pluxel/workbench/internal/react.js': `
export function createWorkbenchBridge(identity, Renderer) {
	return Object.freeze({ identity, Renderer })
}
`,
		'node_modules/@pluxel/workbench/internal/react.d.ts': `
export declare function createWorkbenchBridge(
	identity: unknown,
	Renderer: unknown,
): unknown
`,
	}
}

export async function collectModule(
	lowering: ReturnType<typeof createWorkbenchSemanticLowering>,
	root: string,
	file: string,
	code: string,
) {
	const id = resolve(root, file)
	await writeFile(id, code, 'utf-8')
	const ast = parseStandaloneWithLang(code, id)
	if (!ast) throw new Error(`failed to parse ${file}`)
	await lowering.collect({
		id,
		code,
		ast,
		owners: [{ className: 'SemanticPlugin', definition: owner }],
		resolve: async (source) => (source.startsWith('.') ? resolve(dirname(id), source) : undefined),
	})
}
