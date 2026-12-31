import {
	type RuntimeLoggingHostOptions,
	type PluginLogPolicySnapshot,
	type RuntimeLoggingInput,
} from '@pluxel/core/logging'
import { AsyncLocalStorage } from 'node:async_hooks'
import { getConfig, type Config, type LogRecord } from '@logtape/logtape'
import { describe, expect, it, vi } from 'vitest'
import { resolveLogTapeConfig } from '../../src/logging/config'
import { createCoreTestHost, getCoreTestHostContext } from '../../src/internal-test'
import { prepareCoreContext } from '@pluxel/core/host'

describe('Core native LogTape declarations', () => {
	it('provides a bounded default store for empty and options-only declarations', async () => {
		for (const logtape of [{}, { options: { profile: 'options-only' } }]) {
			await using host = createCoreTestHost({ logtape })
			const root = getCoreTestHostContext(host)
			await prepareCoreContext(root)
			root.logger.debug('stored by default')
			await root.logging!.flush()
			expect(root.logging!.stores.get('default')!.tailWindow(1)[0]?.msg).toBe('stored by default')
		}
	})

	it('accepts native configs and structural factory declarations without a helper brand', async () => {
		const records: LogRecord[] = []
		const native: Config<string, string> = {
			sinks: {
				captured: (record) => {
					records.push(record)
				},
			},
			loggers: [{ category: ['pluxel', 'runtime'], sinks: ['captured'], lowestLevel: 'trace' }],
		}
		{
			await using host = await createCoreTestHost({ logtape: native })
			await prepareCoreContext(getCoreTestHostContext(host))
			getCoreTestHostContext(host).logger.info('native input')
			expect(records.map((record) => record.message.join(''))).toEqual(['native input'])
		}
		let calls = 0
		{
			await using host = await createCoreTestHost({
				logtape: {
					input: ({ createRuntimeLogSink }) => {
						calls++
						return {
							sinks: { bounded: createRuntimeLogSink({ bufferSize: 1 }) },
							loggers: [
								{ category: ['pluxel', 'runtime'], sinks: ['bounded'], lowestLevel: 'trace' },
							],
						}
					},
					options: { profile: 'structural' },
				},
			})
			const root = getCoreTestHostContext(host)
			await prepareCoreContext(root)
			root.logger.info('factory input')
			expect(calls).toBe(1)
			expect(root.logging!.stores.get('default')!.tailWindow(1)[0]?.msg).toBe('factory input')
		}
		expect(getConfig()).toBeNull()
	})

	it('accepts a direct native root factory', async () => {
		let calls = 0
		await using host = await createCoreTestHost({
			logtape: ({ rootId }) => {
				calls++
				expect(rootId).toBeTypeOf('string')
				return { sinks: {}, loggers: [] }
			},
		})
		await prepareCoreContext(getCoreTestHostContext(host))
		expect(calls).toBe(1)
	})
	it('does not evaluate factories, policy stores or native resources while declaring or resolving', () => {
		let configFactories = 0
		let policyFactories = 0
		let records = 0
		let disposals = 0
		const sink = Object.assign((_record: LogRecord) => records++, {
			[Symbol.dispose]() {
				disposals++
			},
		})
		const input: RuntimeLoggingInput = () => {
			configFactories++
			return { sinks: { native: sink }, loggers: [] }
		}
		const declaration = resolveLogTapeConfig({
			input,
			options: {
				policyStore() {
					policyFactories++
					throw new Error('policy factory must wait for preparation')
				},
			},
		})!
		expect(resolveLogTapeConfig(declaration)).toEqual(declaration)
		expect(declaration.input).toBe(input)
		expect(declaration.options.profile).toBe('pluxel')
		expect([configFactories, policyFactories, records, disposals]).toEqual([0, 0, 0, 0])
		expect(getConfig()).toBeNull()
	})

	it('snapshots native routing containers and policy input while retaining resource identities', () => {
		const storage = new AsyncLocalStorage<Record<string, unknown>>()
		const sink = (_record: LogRecord): void => undefined
		const filter = (_record: LogRecord) => true
		const input: Config<string, string> = {
			contextLocalStorage: storage,
			sinks: { native: sink },
			filters: { native: filter },
			loggers: [
				{
					category: ['application'],
					sinks: ['native'],
					filters: ['native'],
					parentSinks: 'forward',
				},
			],
		}
		const initialPluginPolicy: PluginLogPolicySnapshot = {
			version: 3,
			defaultLevel: 'debug',
			overrides: [],
		}
		const options: RuntimeLoggingHostOptions = {
			debugTopics: ['hmr:*'],
			profile: 'production',
			initialPluginPolicy,
		}
		const declaration = resolveLogTapeConfig({ input, options })!
		input.sinks.native = (): void => undefined
		input.filters!.native = 'fatal'
		input.loggers[0]!.sinks!.push('later')
		;(input.loggers[0]!.category as string[]).push('later')
		input.loggers.push({ category: 'later' })
		;(options.debugTopics as string[]).push('later')
		initialPluginPolicy.defaultLevel = 'fatal'
		const snapshot = declaration.input as Config<string, string>
		expect(snapshot.sinks.native).toBe(sink)
		expect(snapshot.filters?.native).toBe(filter)
		expect(snapshot.contextLocalStorage).toBe(storage)
		expect(snapshot.loggers).toEqual([
			{ category: ['application'], sinks: ['native'], filters: ['native'], parentSinks: 'forward' },
		])
		expect(declaration.options.debugTopics).toEqual(['hmr:*'])
		expect(declaration.options.profile).toBe('production')
		expect(declaration.options.initialPluginPolicy?.defaultLevel).toBe('debug')
		expect(Object.isFrozen(declaration)).toBe(true)
		expect(Object.isFrozen(snapshot.loggers)).toBe(true)
		expect(Object.isFrozen(snapshot.sinks)).toBe(true)
		expect(Object.isFrozen(sink)).toBe(false)
		expect(Object.isFrozen(filter)).toBe(false)
		expect(Object.isFrozen(storage)).toBe(false)
		expect(getConfig()).toBeNull()
	})

	it('rejects malformed native objects, native takeover and malformed independent options', () => {
		expect(resolveLogTapeConfig(undefined)).toBeUndefined()
		expect(() => resolveLogTapeConfig({ rootId: 'old-input' } as never)).toThrow(
			'[core.logtape] config.sinks must be an object',
		)
		expect(() => resolveLogTapeConfig({ sinks: {}, loggers: [], reset: true })).toThrow(
			'reset:true is not allowed',
		)
		const invalidOptions: unknown[] = [
			null,
			false,
			42,
			'',
			[],
			{ profile: null },
			{ policyStore: true },
		]
		for (const options of invalidOptions)
			expect(() =>
				resolveLogTapeConfig({ input: { sinks: {}, loggers: [] }, options: options as never }),
			).toThrow('[core.logtape]')
		expect(getConfig()).toBeNull()
	})

	it('appends diagnostic properties and errors to the default console sink while keeping info compact', async () => {
		const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			await using host = createCoreTestHost({ logtape: {} })
			const root = getCoreTestHostContext(host)
			await prepareCoreContext(root)

			const singleError = new Error('single failure')
			const richError = new Error('rich failure')
			root.logger.info('routine startup', { operation: 'boot' })
			root.logger.error('observer failed', { error: singleError })
			root.logger.error('job failed', { jobId: 'job-1', error: richError })

			expect(infoSpy).toHaveBeenCalledOnce()
			expect(infoSpy.mock.calls[0]).not.toContainEqual({ operation: 'boot' })

			expect(errorSpy).toHaveBeenCalledTimes(2)
			expect(errorSpy.mock.calls[0]?.at(-1)).toBe(singleError)
			expect(errorSpy.mock.calls[1]?.at(-1)).toEqual({ jobId: 'job-1', error: richError })
		} finally {
			infoSpy.mockRestore()
			errorSpy.mockRestore()
		}
	})
})
