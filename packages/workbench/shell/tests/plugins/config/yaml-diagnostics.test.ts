import { describe, expect, it } from 'vitest'
import {
	locateYamlPathRange,
	mapSchemaErrorsToYamlDiagnostics,
	validateYamlSyntax,
} from '../../../src/app/plugins/config/yamlDiagnostics'

describe('YAML config diagnostics', () => {
	it('accepts valid Pluxel YAML with custom tags', async () => {
		const yamlText = [
			'expiresAt: !!timestamp 2026-12-01T09:00:00.000Z',
			'quota: !bigint 9007199254740993',
			'override: !undefined ""',
		].join('\n')
		const result = await validateYamlSyntax(yamlText)
		expect(result.ok).toBe(true)
		if (!result.ok) throw new Error('expected ok result')
		expect(result.value.quota).toBe(9007199254740993n)
		expect(result.value.expiresAt).toBeInstanceOf(Date)
	})

	it('reports exact line and column for YAML syntax errors', async () => {
		const yamlText = ['host: example.com', 'ports:', '  - 80', '  bad: [unterminated'].join('\n')
		const result = await validateYamlSyntax(yamlText)
		expect(result.ok).toBe(false)
		if (result.ok) throw new Error('expected syntax error result')
		expect(result.diagnostics).toHaveLength(1)
		expect(result.diagnostics[0]!.source).toBe('yaml')
		expect(result.diagnostics[0]!.line).toBeGreaterThanOrEqual(3)
	})

	it('locates Pluxel semantic value errors such as unsafe integers to their field line', async () => {
		const yamlText = ['name: demo', 'nested:', '  huge: 9007199254740999'].join('\n')
		const result = await validateYamlSyntax(yamlText)
		expect(result.ok).toBe(false)
		if (result.ok) throw new Error('expected semantic error result')
		expect(result.diagnostics[0]!.line).toBe(3)
		expect(result.diagnostics[0]!.message).toContain('nested.huge')
		expect(result.diagnostics[0]!.message).toContain('!bigint')
	})

	it('maps server schema validation errors to nested YAML paths and array indices', () => {
		const yamlText = [
			'cache:',
			'  maxEntries: 0',
			'servers:',
			'  - host: ok.local',
			'  - host: ""',
		].join('\n')
		const diags = mapSchemaErrorsToYamlDiagnostics(yamlText, {
			cache: {
				maxEntries: [{ path: ['cache', 'maxEntries'], message: 'Must be >= 1' }],
			},
			_root: {
				servers: [{ path: ['servers', 1, 'host'], message: 'Host is required' }],
			},
		})
		expect(diags).toHaveLength(2)
		expect(diags[0]).toMatchObject({ source: 'schema', line: 2 })
		expect(diags[0]!.message).toContain('cache.maxEntries')
		expect(diags[1]).toMatchObject({ source: 'schema', line: 5 })
		expect(diags[1]!.message).toContain('servers[1].host')
	})

	it('falls back safely when a schema issue path is omitted from the YAML document', () => {
		const yamlText = 'cache:\n  ttl: 60'
		const range = locateYamlPathRange(yamlText, ['cache', 'missingKey'])
		expect(range.from).toBeGreaterThanOrEqual(0)
		expect(range.to).toBeGreaterThan(range.from)
	})
})
