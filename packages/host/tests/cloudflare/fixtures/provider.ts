import { BasePlugin, Plugin } from '@pluxel/core'

async function failureCode(operation: Promise<unknown>) {
	try {
		await operation
	} catch (error) {
		if (error instanceof Error && 'code' in error) return error.code
		throw error
	}
	throw new Error('The Worker accepted an unsupported storage operation')
}

@Plugin()
export class ExtraProvider extends BasePlugin {
	private readonly fetcher = this.ctx.fetch

	protected override init() {
		this.ctx.logger.info('Worker provider ready')
	}

	async read() {
		const response = await this.fetcher('https://module.test/value')
		return response.text()
	}
}

@Plugin()
export class RequestProvider extends BasePlugin {
	private readonly generation = crypto.randomUUID()

	protected override async init() {
		await this.ctx.state.open({ ordinal: 0 })
	}

	async deploymentProbe() {
		const { value, source, writable } = await this.ctx.vault.kv().get<string>('probe')
		return { value, source, writable, generation: this.generation }
	}

	async storageLimits() {
		return {
			file: await failureCode(this.ctx.fs({ durable: true, writable: true })),
			durableStore: await failureCode(this.ctx.state.open({ ordinal: 0 }, { durable: true })),
			vaultWrite: await failureCode(this.ctx.vault.kv().set('probe', 'replacement')),
		}
	}

	async load(id: string, signal: AbortSignal) {
		const response = await this.ctx.fetch(`https://backend.test/${encodeURIComponent(id)}`, {
			signal,
		})
		const value = await response.text()
		const store = await this.ctx.state.open({ ordinal: 0 })
		const ordinal = store.state.ordinal + 1
		store.setState(() => ({ ordinal }))
		await this.ctx.state.flush()
		return { value, ordinal, generation: this.generation }
	}
}
