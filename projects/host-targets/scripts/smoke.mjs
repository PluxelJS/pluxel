import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
	cp,
	mkdir,
	mkdtempDisposable,
	readdir,
	readFile,
	rename,
	symlink,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
import { createServer, preview } from 'vite'

const run = promisify(execFile)
const root = resolve(import.meta.dirname, '..')
const repositoryRoot = resolve(root, '../..')
const targetAddress = (httpServer) => `http://127.0.0.1:${httpServer.address().port}`
async function waitForResult(page, host, message, visits) {
	const target = page.locator(`[data-host="${host}"]`)
	const messagePattern = RegExp.escape(JSON.stringify(message))
	let ready = target.filter({ hasText: new RegExp(`"message"\\s*:\\s*${messagePattern}`) })
	if (visits !== undefined) {
		ready = ready.filter({ hasText: new RegExp(`"visits"\\s*:\\s*${visits}(?=\\s*[,}])`) })
	}
	try {
		const result = JSON.parse(await ready.textContent())
		assert.equal(result.message, message)
		if (visits !== undefined) assert.equal(result.visits, visits)
		return result
	} catch (error) {
		const output = await target.allTextContents()
		throw new Error(
			`${host} did not return ${JSON.stringify(message)}. Output ${JSON.stringify(output)}`,
			{
				cause: error,
			},
		)
	}
}

async function prepareAppFixture(directory, plugins) {
	for (const path of [
		'src',
		'public',
		'index.html',
		'package.json',
		'tsconfig.json',
		'wrangler.jsonc',
		'vite.config.ts',
		'vite.dev.ts',
	]) {
		await cp(join(root, path), join(directory, path), { recursive: true })
	}
	const viteConfigPath = join(directory, 'vite.config.ts')
	const viteConfig = await readFile(viteConfigPath, 'utf8')
	await writeFile(
		viteConfigPath,
		viteConfig.replace(
			"'../../scripts/vite-tasks'",
			JSON.stringify(resolve(repositoryRoot, 'scripts/vite-tasks')),
		),
	)
	for (const [relativePath, target] of [
		['tsconfig.json', '../../tsconfig.json'],
		['src/cloudflare/tsconfig.json', '../../../../tsconfig.json'],
	]) {
		const configPath = join(directory, relativePath)
		const configSource = await readFile(configPath, 'utf8')
		await writeFile(
			configPath,
			configSource.replace(target, resolve(repositoryRoot, 'tsconfig.json')),
		)
	}
	await symlink(join(root, 'plugins/node_modules'), join(plugins, 'node_modules'), 'dir')
	const modules = join(directory, 'node_modules')
	const scope = join(modules, '@pluxel-example')
	await mkdir(scope, { recursive: true })
	for (const name of await readdir(join(root, 'node_modules'))) {
		if (name.startsWith('.') || name === '@pluxel-example') continue
		await symlink(join(root, 'node_modules', name), join(modules, name), 'dir')
	}
	await symlink(plugins, join(scope, 'host-targets-plugins'), 'dir')
}

async function editPlugin(file, source) {
	await writeFile(file + '.next', source)
	await rename(file + '.next', file)
}

async function prepareAuthProbe(directory) {
	const auth = resolve(root, '../../plugins/auth')
	const probe = join(directory, 'src/auth')
	await mkdir(probe, { recursive: true })
	for (const file of ['crypto.ts', 'password.ts', 'sessions.ts', 'totp.ts'])
		await cp(join(auth, 'src', file), join(probe, file))
	await symlink(join(auth, 'node_modules'), join(probe, 'node_modules'), 'dir')
	await writeFile(
		join(probe, 'verify.ts'),
		`
import { hashPassword, verifyPassword } from './password'
import { verifyTotp } from './totp'
import { SessionStore } from './sessions'
export async function verifyAuthCrypto() {
	const password = 'portable smoke credential'
	const record = await hashPassword(password)
	if (record.algorithm !== 'pbkdf2-sha256' || !await verifyPassword(password, record) ||
		await verifyPassword('wrong password', record)) throw new Error('Auth password check failed')
	const totp = { secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', lastAcceptedCounter: -1 }
	if (await verifyTotp('287082', totp, 59000) !== 1 ||
		await verifyTotp('287082', { ...totp, lastAcceptedCounter: 1 }, 59000) !== undefined)
		throw new Error('Auth TOTP check failed')
	const sessions = new SessionStore()
	const { ticket } = sessions.issueCommit({ subject: 'smoke' }, 'password', true)
	if (!sessions.commit(ticket, true)?.includes('Secure') || sessions.commit(ticket, true))
		throw new Error('Auth session commit failed')
}
`,
	)
	const browser = join(directory, 'src/browser.worker.ts')
	const browserEntry = await readFile(browser, 'utf8')
	const startup = 'const ready = startEmbeddedHost(demoApplication(plugins), { env })'
	assert.ok(browserEntry.includes(startup))
	await writeFile(
		browser,
		"import { verifyAuthCrypto } from './auth/verify'\n" +
			browserEntry.replace(
				startup,
				'const ready = verifyAuthCrypto().then(() => startEmbeddedHost(demoApplication(plugins), { env }))',
			),
	)
	const worker = join(directory, 'src/cloudflare/entry.ts')
	const entry = await readFile(worker, 'utf8')
	const handler = 'async fetch(request, bindings, ctx) {'
	assert.ok(entry.includes(handler))
	await writeFile(
		worker,
		"import { verifyAuthCrypto } from '../auth/verify'\n" +
			entry.replace(handler, handler + '\n\t\tawait verifyAuthCrypto()'),
	)
}

process.env.CLOUDFLARE_CF_FETCH_ENABLED ??= 'false'

let browser
try {
	const temporary = tmpdir()
	await using release = await mkdtempDisposable(join(temporary, 'pluxel-host-targets-release-'))
	const archive = join(release.path, 'plugins.tgz')
	await run('vp', ['pm', 'pack', '--out', archive], { cwd: join(root, 'plugins') })
	await run('tar', ['-xzf', archive, '-C', release.path])
	const packagedPlugins = join(release.path, 'package')
	const packagedFiles = await readdir(packagedPlugins)
	assert.ok(!packagedFiles.includes('src'))
	await prepareAppFixture(release.path, packagedPlugins)
	await prepareAuthProbe(release.path)
	await writeFile(join(release.path, '.dev.vars'), 'GREETING_NAME=Kai\n')
	await run('vp', ['build'], {
		cwd: release.path,
		env: { ...process.env, VITE_GREETING_NAME: 'Mei' },
	})
	await run('vp', ['build', '--mode', 'node'], { cwd: release.path })

	const { stdout } = await run(process.execPath, ['dist/node/node-main.js'], {
		cwd: release.path,
		env: { ...process.env, GREETING_NAME: 'Ada' },
	})
	const nodeArtifact = JSON.parse(stdout)
	assert.equal(nodeArtifact.host, 'node')
	assert.equal(nodeArtifact.visits, 1)
	assert.equal(nodeArtifact.source, 'Node Fetch transport')
	assert.equal(nodeArtifact.message, 'Hello, Ada!')
	assert.equal(nodeArtifact.plugin, 'package:@pluxel-example/host-targets-plugins::Consumer')

	const built = await preview({ root: release.path, preview: { host: '127.0.0.1', port: 0 } })
	try {
		browser = process.env.PLAYWRIGHT_WS_ENDPOINT
			? await chromium.connect(process.env.PLAYWRIGHT_WS_ENDPOINT, { exposeNetwork: '<loopback>' })
			: await chromium.launch({ headless: true })
		const page = await browser.newPage()
		try {
			await page.goto(targetAddress(built.httpServer))
			const web = await waitForResult(page, 'browser', 'Hello, Mei!', 1)
			const edge = await waitForResult(page, 'cloudflare', 'Hello, Kai!', 1)
			assert.equal(web.source, 'Browser Fetch')
			assert.equal(edge.source, 'workerd Service Binding')
			assert.equal(web.plugin, nodeArtifact.plugin)
			assert.equal(edge.plugin, nodeArtifact.plugin)
			await page.getByRole('button', { name: 'Run plugins' }).click()
			const [nextWeb, nextEdge] = await Promise.all([
				waitForResult(page, 'browser', web.message, 2),
				waitForResult(page, 'cloudflare', edge.message, 2),
			])
			assert.equal(nextWeb.generation, web.generation)
			assert.equal(nextEdge.generation, edge.generation)
		} finally {
			await page.close()
		}
	} finally {
		await built.close()
	}

	// The development update edits only a disposable source tree.
	await using fixture = await mkdtempDisposable(join(temporary, 'pluxel-host-targets-smoke-'))
	const plugins = join(fixture.path, 'plugins')
	await cp(join(root, 'plugins'), plugins, {
		recursive: true,
		filter: (source) => basename(source) !== 'node_modules',
	})
	await prepareAppFixture(fixture.path, plugins)
	// Preview initializes Vite's ambient production mode in this test process.
	process.env.NODE_ENV = 'development'
	const dev = await createServer({
		root: fixture.path,
		server: { host: '127.0.0.1', port: 0, strictPort: true },
	})
	try {
		await dev.listen()
		const page = await browser.newPage()
		try {
			const address = targetAddress(dev.httpServer)
			await page.goto(address)
			const before = await waitForResult(page, 'node', 'Hello, Pluxel!')
			const web = await waitForResult(page, 'browser', before.message)
			const edge = await waitForResult(page, 'cloudflare', before.message)
			assert.equal(web.plugin, before.plugin)
			assert.equal(edge.plugin, before.plugin)
			assert.ok(edge.visits >= 1)
			await page.evaluate(() => {
				window.hostTargetsSmoke = true
			})

			const file = join(fixture.path, 'plugins/src/index.ts')
			const source = await readFile(file, 'utf8')
			const updated = source.replace('Hello, ', 'Updated, ')
			assert.notEqual(updated, source)
			await editPlugin(file, updated)
			const immediate = await fetch(`${address}/api/node`, {
				method: 'POST',
				signal: AbortSignal.timeout(10_000),
			})
			assert.ok(immediate.ok, await immediate.text())

			const updatedMessage = 'Updated, Pluxel!'
			const [nodeResult, browserResult, edgeResult] = await Promise.all([
				waitForResult(page, 'node', updatedMessage),
				waitForResult(page, 'browser', updatedMessage),
				waitForResult(page, 'cloudflare', updatedMessage),
			])
			assert.equal(browserResult.plugin, before.plugin)
			assert.ok(
				browserResult.visits > web.visits,
				'Browser HMR retains the worker and its plugin state',
			)
			assert.notEqual(browserResult.generation, web.generation)
			assert.equal(await page.evaluate(() => window.hostTargetsSmoke), true)
			assert.equal(nodeResult.plugin, before.plugin)
			assert.ok(nodeResult.visits > before.visits, 'Node HMR retains the plugin state')
			assert.notEqual(nodeResult.generation, before.generation)
			assert.equal(edgeResult.plugin, before.plugin)
			assert.ok(
				edgeResult.visits > edge.visits,
				'Cloudflare HMR retains the isolate Host and plugin state',
			)
			assert.notEqual(edgeResult.generation, edge.generation)

			const rejection = 'Rejected demo edit'
			await editPlugin(file, `${updated}\nthrow new Error(${JSON.stringify(rejection)})\n`)
			await Promise.all(
				Object.entries({
					node: rejection,
					browser: 'Worker plugin module failed to evaluate',
					cloudflare: 'Worker plugin module failed to evaluate',
				}).map(([host, hasText]) =>
					page.locator(`[data-host="${host}"]`).filter({ hasText }).waitFor(),
				),
			)
			const retained = await fetch(`${address}/api/node`, {
				method: 'POST',
				signal: AbortSignal.timeout(10_000),
			})
			assert.ok(retained.ok)
			const retainedResult = await retained.json()
			assert.equal(retainedResult.generation, nodeResult.generation)
			const lastGood = await fetch(`${address}/api/cloudflare`, {
				method: 'POST',
				signal: AbortSignal.timeout(10_000),
			})
			assert.equal(lastGood.status, 200)
			const retainedEdge = await lastGood.json()
			assert.equal(retainedEdge.message, updatedMessage)
			assert.equal(retainedEdge.generation, edgeResult.generation)
			assert.ok(retainedEdge.visits > edgeResult.visits)
			await page.locator('button').click()
			const retainedBrowser = await waitForResult(page, 'browser', updatedMessage)
			assert.equal(retainedBrowser.generation, browserResult.generation)
			assert.ok(retainedBrowser.visits > browserResult.visits)

			const recovered = 'Recovered, Pluxel!'
			await editPlugin(file, source.replace('Hello, ', 'Recovered, '))
			await Promise.all(
				['node', 'browser', 'cloudflare'].map((host) => waitForResult(page, host, recovered)),
			)

			const configFile = join(fixture.path, 'src/demo-plugins.ts')
			const config = await readFile(configFile, 'utf8')
			const configured = config.replace(
				'portablePlugin(Provider, { config })',
				"portablePlugin(Provider, { config: { ...config, name: 'App reload' } })",
			)
			assert.notEqual(configured, config)
			await editPlugin(configFile, configured)
			const configuredResult = await waitForResult(page, 'browser', 'Recovered, App reload!')
			assert.equal(configuredResult.visits, 1, 'A declaration change starts a fresh browser Host')
			const configuredEdge = await waitForResult(page, 'cloudflare', 'Recovered, App reload!')
			assert.equal(configuredEdge.visits, 1, 'A declaration change starts a fresh Cloudflare Host')

			const bootstrap = join(fixture.path, 'src/browser.worker.ts')
			const workerSource = await readFile(bootstrap, 'utf8')
			const changedWorker = workerSource.replace(
				"{ kind: 'result', value } satisfies BrowserReply",
				"{ kind: 'result', value: { ...value, message: 'New worker: ' + value.message } } satisfies BrowserReply",
			)
			assert.notEqual(changedWorker, workerSource)
			await editPlugin(bootstrap, changedWorker)
			const restarted = await waitForResult(page, 'browser', 'New worker: Recovered, App reload!')
			assert.equal(restarted.visits, 1, 'An edit to the worker bootstrap starts a fresh Host')
		} finally {
			await page.close()
		}
	} finally {
		await dev.close()
	}
} finally {
	await browser?.close()
}

console.log('Node, browser module worker and workerd builds and Vite updates passed.')
