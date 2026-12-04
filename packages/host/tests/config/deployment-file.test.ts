import { chmod, lstat, readFile, readdir, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parsePluginDefinitionReference } from '@pluxel/core'
import { expect, it } from 'vitest'
import {
	patchDeploymentConfig,
	readDeploymentFile,
	writeDeploymentFile,
} from '../../src/deployment-file'
import { createWorkspace } from '../support/workspace'

const bot = 'package:demo::Bot'
const chart = 'package:charts::Chart'
const east = bot + '#fork=east'

it('locates exact value paths and previews one batch while preserving unrelated input bytes', async () => {
	await using workspace = await createWorkspace('offline-deployment')
	const file = join(workspace.root, 'pluxel.yaml')
	const original = [
		'\uFEFF# local deployment',
		'version: 1',
		'pluginNodes:',
		`  '${bot}':`,
		'    autoStart: false',
		`  '${east}':`,
		'    config:',
		'      ids: [1, 2] # preserve',
		'      counter: !bigint 12345678901234567890',
		'      raw: !!binary AQID',
		'      obsolete: true',
		`  '${chart}': {config: {enabled: false, color: red}} # flow`,
		`  '${east}-standby': {config: {raw: "  same  "}} # untouched`,
		'',
	].join('\r\n')
	await writeFile(file, original)
	await chmod(file, 0o640)
	const snapshot = await readDeploymentFile(file)
	const nodes = snapshot.nodesFor(parsePluginDefinitionReference(bot))
	expect(Object.isFrozen(snapshot.nodes)).toBe(true)
	expect(snapshot.nodes.map((node) => node.reference)).toEqual([
		bot,
		east,
		chart,
		east + '-standby',
	])
	const matches = snapshot.nodes.filter((node) => node.locate(['counter']))
	expect(matches).toHaveLength(1)
	expect(matches[0]).toBe(nodes[1])
	expect(nodes.map((node) => node.reference)).toEqual([bot, east, east + '-standby'])
	expect(nodes[0]).toMatchObject({ managedInput: null, location: { line: 4, column: 3 } })
	expect(nodes[0]!.locate([])).toBeUndefined()
	expect(nodes[1]!.locate(['ids', 1])).toEqual({ line: 8, column: 16 })
	expect(nodes[1]!.locate(['ids', 2])).toBeUndefined()
	expect(nodes[1]!.locate(['counter', 'field'])).toBeUndefined()
	const exposed = nodes[1]!.managedInput!.raw as Uint8Array
	exposed[0] = 99
	expect(nodes[1]!.managedInput!.raw).toEqual(Uint8Array.from([1, 2, 3]))
	const draft = await patchDeploymentConfig(snapshot, [
		{ node: nodes[1]!.address, set: { ids: [3, 4] }, remove: [['obsolete']] },
		{ node: chart, set: { enabled: true } },
		{ node: east, set: { counter: 12345678901234567891n } },
	])
	expect(await readFile(file, 'utf8')).toBe(original)
	expect(draft.diff).toContain('obsolete: true')
	expect(draft.diff).not.toContain('standby')
	expect(draft.text).toContain(`  '${east}-standby': {config: {raw: "  same  "}} # untouched\r\n`)
	expect(draft.text).toContain('raw: !!binary AQID\r\n')
	expect(draft.text).toContain('# preserve\r\n')
	await writeDeploymentFile(draft)
	expect(await readFile(file, 'utf8')).toBe(draft.text)
	const committed = await stat(file)
	expect(committed.mode & 0o777).toBe(0o640)
	const saved = await readDeploymentFile(file)
	expect(saved.nodesFor(bot)[1]!.managedInput).toMatchObject({
		ids: [3, 4],
		counter: 12345678901234567891n,
	})
	expect(saved.nodesFor(bot)[1]!.managedInput).not.toHaveProperty('obsolete')
	expect(saved.nodesFor(chart)[0]!.managedInput).toEqual({ enabled: true, color: 'red' })
	await writeDeploymentFile(draft)
	const noop = await patchDeploymentConfig(saved, [{ node: chart, set: { enabled: true } }])
	expect(noop.diff).toBe('')
	await writeDeploymentFile(noop)
	const repeated = await stat(file)
	expect(repeated.ino).toBe(committed.ino)
})

it('keeps the original bytes and write baseline when a batch restores all saved inputs', async () => {
	await using workspace = await createWorkspace('restored-offline-deployment')
	const file = join(workspace.root, 'pluxel.yaml')
	const original = [
		'\uFEFF# operator notes',
		'version: 1',
		'pluginNodes:',
		`  '${bot}':`,
		'    config:',
		'      counter: !bigint 42 # manual spelling',
		'      raw: !!binary AQI=',
		'      icon: !blob { type: text/plain, bytes: !!binary YWI= }',
		`  '${chart}': {autoStart: false} # policy only`,
		'',
	].join('\r\n')
	await writeFile(file, original)
	const snapshot = await readDeploymentFile(file)
	const draft = await patchDeploymentConfig(snapshot, [
		{ node: bot, set: { counter: 0n, raw: new Uint8Array([0]) } },
		{ node: chart, set: { temporary: true } },
		{ node: bot, set: { counter: 42n, raw: new Uint8Array([1, 2]) } },
		{ node: chart, remove: [['temporary']] },
	])
	expect(draft.text).toBe(original)
	expect(draft.diff).toBe('')
	await writeDeploymentFile(draft)
	const restored = await patchDeploymentConfig(snapshot, [
		{ node: bot, set: { icon: new Blob(['ab'], { type: 'text/plain' }) } },
	])
	expect(restored.text).toBe(original)
	await expect(
		patchDeploymentConfig(snapshot, [
			{ node: bot, set: { counter: 0n } },
			{ node: bot, set: { counter: 42n } },
			{ node: bot, remove: [['counter', 'child']] },
		]),
	).rejects.toThrow(`Invalid config patch [2] for ${bot}`)
	await writeFile(file, original + '# external edit\r\n')
	await expect(writeDeploymentFile(draft)).rejects.toMatchObject({ code: 'revision_conflict' })
	expect(await readFile(file, 'utf8')).toBe(original + '# external edit\r\n')
})

it('distinguishes an explicit empty config from an absent config across a batch', async () => {
	await using workspace = await createWorkspace('empty-saved-input')
	const file = join(workspace.root, 'pluxel.yaml')
	await writeFile(
		file,
		`version: 1\npluginNodes:\n  '${bot}': {autoStart: false}\n  '${chart}': {autoStart: false, config: {}}\n`,
	)
	const snapshot = await readDeploymentFile(file)
	const draft = await patchDeploymentConfig(snapshot, [
		{ node: bot, set: {} },
		{ node: chart, set: { temporary: 1 } },
		{ node: chart, remove: [['temporary']] },
	])
	await writeDeploymentFile(draft)
	const saved = await readDeploymentFile(file)
	expect(saved.nodesFor(bot)[0]?.managedInput).toEqual({})
	expect(saved.nodesFor(chart)[0]?.managedInput).toBeNull()
})

it('refuses stale content including comment-only edits and serializes competing writes through symlinks', async () => {
	await using workspace = await createWorkspace('concurrent-offline-deployment')
	const file = join(workspace.root, 'pluxel.yaml')
	const alias = join(workspace.root, 'selected.yaml')
	const original = 'version: 1\n'
	await writeFile(file, original)
	await symlink(file, alias)
	const a = await patchDeploymentConfig(await readDeploymentFile(alias), [
		{ node: bot, set: { count: 1 } },
	])
	const b = await patchDeploymentConfig(await readDeploymentFile(file), [
		{ node: bot, set: { count: 2 } },
	])
	await writeFile(file, original + '# edited\n')
	await expect(writeDeploymentFile(a)).rejects.toMatchObject({ code: 'revision_conflict' })
	expect(await readFile(file, 'utf8')).toBe(original + '# edited\n')
	await writeFile(file, original)
	const result = await Promise.allSettled([writeDeploymentFile(a), writeDeploymentFile(b)])
	expect(result.map((outcome) => outcome.status)).toEqual(['fulfilled', 'rejected'])
	expect(result[1]).toMatchObject({ reason: { code: 'revision_conflict' } })
	expect(await readFile(alias, 'utf8')).toBe(a.text)
	const aliasStats = await lstat(alias)
	expect(aliasStats.isSymbolicLink()).toBe(true)
	const entries = await readdir(workspace.root)
	expect(entries.sort()).toEqual(['pluxel.yaml', 'selected.yaml'])
})

it('creates a missing document only for an effective patch and leaves bad batches unsaved', async () => {
	await using workspace = await createWorkspace('new-offline-deployment')
	const file = join(workspace.root, 'pluxel.yaml')
	const fresh = await readDeploymentFile(file)
	expect(fresh.text).toBeUndefined()
	expect(fresh.nodes).toEqual([])
	expect(fresh.nodesFor(bot)).toEqual([])
	const noop = await patchDeploymentConfig(fresh, [{ node: bot, remove: [['x']] }])
	expect(noop.diff).toBe('')
	await writeDeploymentFile(noop)
	expect(await readdir(workspace.root)).toEqual([])
	await expect(
		patchDeploymentConfig(fresh, [
			{ node: bot, set: { x: 1 } },
			{ node: chart, remove: [[]] },
		]),
	).rejects.toThrow('paths')
	expect(await readdir(workspace.root)).toEqual([])
	const draft = await patchDeploymentConfig(fresh, [{ node: bot, set: { x: true } }])
	await writeDeploymentFile(draft)
	const saved = await readDeploymentFile(file)
	expect(saved.nodesFor(bot)[0]?.managedInput).toEqual({ x: true })
	const created = await stat(file)
	expect(created.mode & 0o777).toBe(0o600)
	await writeFile(file, 'version: broken\n')
	await expect(readDeploymentFile(file)).rejects.toMatchObject({
		stage: 'deployment',
		path: ['version'],
	})
	expect(await readFile(file, 'utf8')).toBe('version: broken\n')
})

it('leaves another writer’s unpublished file intact and can retry after recovery', async () => {
	await using workspace = await createWorkspace('pending-offline-deployment')
	const file = join(workspace.root, 'pluxel.yaml')
	const pending = join(workspace.root, '.pluxel.yaml.pluxel-pending')
	await writeFile(file, 'version: 1\n')
	const draft = await patchDeploymentConfig(await readDeploymentFile(file), [
		{ node: bot, set: { count: 2 } },
	])
	await writeFile(pending, '# interrupted writer\n')
	await expect(writeDeploymentFile(draft)).rejects.toMatchObject({
		code: 'revision_conflict',
		message: expect.stringContaining(pending),
	})
	expect(await readFile(file, 'utf8')).toBe('version: 1\n')
	expect(await readFile(pending, 'utf8')).toBe('# interrupted writer\n')
	await unlink(pending)
	await writeDeploymentFile(draft)
	expect(await readFile(file, 'utf8')).toBe(draft.text)
})
