declare module 'cloudflare:workers' {
	export const env: {
		KV: {
			get(key: string): Promise<string | null>
			put(key: string, body: string): Promise<void>
		}
		DB: {
			prepare(sql: string): {
				bind(...values: string[]): {
					first<T>(column: string): Promise<T | null>
					run(): Promise<unknown>
				}
			}
		}
		WRITE_GATE: { fetch(request: Request): Promise<Response> }
	}
}
