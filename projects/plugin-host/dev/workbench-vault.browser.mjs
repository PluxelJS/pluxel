import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateVaultDeployKey } from '@pluxel/core/vault'
import { vitePreset } from '@pluxel/services/vite'
import { readWorkbenchLayout } from '@pluxel/workbench/client'
import { WorkbenchHost } from '@pluxel/workbench/server'
import { RpcStub } from 'capnweb'
import { chromium, expect } from 'playwright/test'
import { createServer } from 'vite'

// After building @pluxel/workbench#compile-lib, run vp exec node dev/workbench-vault.browser.mjs
// from projects/plugin-host.
const project = fileURLToPath(new URL('../', import.meta.url))
const { version: capnweb } = JSON.parse(
	await readFile(join(project, 'node_modules/capnweb/package.json'), 'utf8'),
)
const basepath = '/__pluxel/workbench'
const vaultTitle = 'Vault 密钥库管理'
const rendererFailure = 'Workbench View 打开失败'
const pageOptions = { viewport: { width: 1440, height: 900 }, locale: 'zh-CN' }

async function withVaultHost(bindings, run) {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-vault-browser-'))
	let server
	let host
	try {
		await cp(new URL('./fixtures/vault-workbench.ts', import.meta.url), join(root, 'app.ts'))
		await symlink(join(project, 'node_modules'), join(root, 'node_modules'), 'dir')
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({
				name: '@test/vault-workbench-browser',
				type: 'module',
				dependencies: { capnweb },
			}),
		)
		await writeFile(
			join(root, 'tsconfig.json'),
			JSON.stringify({ extends: join(project, 'tsconfig.json'), include: ['app.ts'] }),
		)
		server = await createServer({
			root,
			configFile: false,
			cacheDir: join(root, 'vite-cache'),
			server: { port: 0, host: '127.0.0.1', hmr: false },
			plugins: [
				vitePreset({ entry: './app.ts', bindings }),
				{
					name: 'test:vault-fixture-host',
					api: {
						pluxelHost: {
							attach({ host: fixtureHost }) {
								host = fixtureHost
							},
						},
					},
				},
			],
		})
		await server.listen()
		const listener = server.httpServer?.address()
		assert.ok(listener && typeof listener === 'object', 'Expected a loopback HTTP listener')
		assert.ok(host, 'The Vault fixture Host started')
		const entry = async () => {
			using session = host.ctx
				.service(WorkbenchHost)
				.createSession({ provider: 'browser-acceptance', subject: 'vault-workbench' }, () => {})
			using target = new RpcStub(session.target)
			const layout = await readWorkbenchLayout(target, { target: null })
			return layout.entries.find(
				({ placement }) => placement.kind === 'route' && placement.path === '/vault',
			)
		}
		await expect
			.poll(
				async () => {
					const current = await entry()
					return current?.federatedViewRef?.manifestUrl
				},
				{ timeout: 60000 },
			)
			.toMatch(/\/mf-manifest\.json$/)
		const publication = await entry()
		const origin = 'http://127.0.0.1:' + listener.port
		await run({
			host,
			owner: publication.target.node,
			manifest: new URL(publication.federatedViewRef.manifestUrl, origin),
			shell: origin + basepath,
		})
	} finally {
		try {
			await server?.close()
		} finally {
			await rm(root, { recursive: true, force: true })
		}
	}
}

const catalogVault = (page) =>
	page.getByRole('region', { name: '全部应用' }).getByRole('button', { name: /^Vault(?: · |$)/ })
const button = (page, name) => page.getByRole('button', { name, exact: true })
const tab = (page, name) => page.getByRole('tab', { name, exact: true })
const vaultHeading = (page) => page.getByRole('heading', { name: vaultTitle, exact: true })

async function showSecurity(page, shell) {
	await page.locator('.plx-activity [aria-label="认证与安全"]').click()
	await expect(page).toHaveURL(shell + '/security')
	await expect(page.getByRole('heading', { name: '管理访问', exact: true })).toBeVisible()
	await expect(page.getByText('访问策略', { exact: true })).toBeVisible()
	await expect(button(page, '解锁 Vault')).toHaveCount(0)
	await expect(button(page, '保存接收者')).toHaveCount(0)
	return page.getByRole('link', { name: '打开应用目录' })
}

async function selectScope(page, namespace) {
	await page.getByRole('combobox', { name: '已有作用域', exact: true }).click()
	await page.getByRole('option', { name: new RegExp(' · ' + namespace + '$') }).click()
}

async function verifyExistingScope(page, namespace = 'existing-namespace') {
	await selectScope(page, namespace)
	await expect(page.getByText('existing-browser-credential', { exact: true })).toBeVisible()
}

const websocket = process.env.PLAYWRIGHT_WS_ENDPOINT
const browser = websocket
	? await chromium.connect(websocket, { exposeNetwork: '<loopback>' })
	: await chromium.launch()

try {
	await withVaultHost({}, async ({ host, owner, manifest, shell }) => {
		const page = await browser.newPage(pageOptions)
		try {
			const rendererRequests = []
			const producerBase = new URL('.', manifest).href
			page.on('request', (request) => {
				if (request.url().startsWith(producerBase)) rendererRequests.push(request.url())
			})
			await page.goto(shell + '/apps')
			await expect(catalogVault(page)).toBeEnabled()
			assert.deepEqual(rendererRequests, [], 'The application catalog does not fetch the renderer')
			await catalogVault(page).click()
			await expect(vaultHeading(page)).toBeVisible()
			assert.ok(rendererRequests.includes(manifest.href))
			await verifyExistingScope(page)

			await tab(page, '预置凭据').click()
			await page.getByRole('combobox', { name: '目标插件', exact: true }).click()
			await page.getByRole('option', { name: /^New Vault Consumer/ }).click()
			await page.getByLabel('命名空间（可选）', { exact: true }).fill('new-browser-namespace')
			await page.getByLabel('凭据名称', { exact: true }).fill('new-browser-credential')
			await page.getByLabel('新凭据值（纯文本）', { exact: true }).fill('fixture-only')
			await button(page, '写入凭据').click()
			await expect(page.getByRole('status').filter({ hasText: '已保存凭据' })).toBeVisible()
			await tab(page, '已有').click()
			await selectScope(page, 'new-browser-namespace')
			await expect(page.getByText('new-browser-credential', { exact: true })).toBeVisible()

			const tabs = tab(page, 'Vault')
			const originalPanel = await tabs.getAttribute('aria-controls')
			await button(page, '复制当前标签页').click()
			await expect(tabs).toHaveCount(2)
			const copy = tabs.and(page.locator('[aria-selected="true"]'))
			await expect(copy).not.toHaveAttribute('aria-controls', originalPanel)
			const recipients = page.getByRole('textbox', { name: '部署接收者公钥', exact: true })
			await expect(recipients).toBeEditable()
			const previousRecipients = await recipients.inputValue()
			await recipients.fill('invalid-age-public-key')
			await button(page, '保存接收者').click()
			await expect(page.getByRole('alert')).toContainText(
				/Invalid Vault age recipient|Runtime control operation failed/,
			)
			await expect(recipients).toHaveValue('invalid-age-public-key')
			const { publicKey } = await generateVaultDeployKey()
			const updatedRecipients = [previousRecipients, publicKey].filter(Boolean).join('\n')
			await recipients.fill(updatedRecipients)
			await button(page, '保存接收者').click()
			await expect(page.getByRole('status').filter({ hasText: '部署接收者已保存' })).toBeVisible()
			await copy.locator('[title="关闭标签"]').click()
			await expect(tabs).toHaveAttribute('aria-controls', originalPanel)
			await tabs.click()
			await button(page, '刷新').click()
			await expect(recipients).toHaveValue(updatedRecipients)
			await verifyExistingScope(page)

			await host.stopNode(owner)
			await expect(page.getByText('页面不存在', { exact: true })).toBeVisible()
			await expect(vaultHeading(page)).toHaveCount(0)
			await page.goto(shell + '/vault')
			await expect(page.getByText('页面不存在', { exact: true })).toBeVisible()
			const appDirectory = await showSecurity(page, shell)
			await appDirectory.click()
			await expect(page).toHaveURL(shell + '/apps')
			await expect(catalogVault(page)).toHaveCount(0)

			await host.startNode(owner)
			await expect(catalogVault(page)).toBeEnabled({ timeout: 20000 })
			await catalogVault(page).click()
			await expect(vaultHeading(page)).toBeVisible()
			await verifyExistingScope(page)
		} finally {
			await page.close()
		}

		const failedPage = await browser.newPage(pageOptions)
		try {
			await failedPage.route(manifest.href, (route) => route.abort())
			await failedPage.goto(shell + '/apps')
			await catalogVault(failedPage).click()
			await expect(failedPage.getByText(rendererFailure, { exact: true })).toBeVisible()
			await expect(await showSecurity(failedPage, shell)).toBeVisible()
		} finally {
			await failedPage.close()
		}
	})
	console.log('PASS Vault catalog, credentials, recipients, document lifetime and renderer failure')

	const identity = await generateVaultDeployKey()
	const mismatched = await generateVaultDeployKey()
	await withVaultHost({ readonlyRecipient: identity.publicKey }, async ({ shell }) => {
		const page = await browser.newPage(pageOptions)
		try {
			await page.goto(shell + '/apps')
			await catalogVault(page).click()
			await expect(vaultHeading(page)).toBeVisible()
			await expect(page.getByText('只读', { exact: true })).toBeVisible()
			await expect(page.getByText('当前暂无 Vault 作用域。', { exact: true })).toBeVisible()
			const unlock = button(page, '解锁 Vault')
			const privateKey = page.getByLabel('部署私钥（可选）', { exact: true })
			await privateKey.fill(mismatched.privateKey)
			await unlock.click()
			await expect(
				page.getByRole('alert').filter({ hasText: /Cannot open Vault release/ }),
			).toBeVisible()
			await privateKey.fill(identity.privateKey)
			await unlock.click()
			await expect(unlock).toHaveCount(0)
			await verifyExistingScope(page, '默认命名空间')
			await expect(button(page, '写入凭据')).toHaveCount(0)
			await expect(
				page.getByRole('textbox', { name: '部署接收者公钥', exact: true }),
			).toBeDisabled()
			await expect(button(page, '保存接收者')).toBeDisabled()
		} finally {
			await page.close()
		}
	})
	console.log('PASS Vault unlock rejection, successful unlock and read-only metadata')
} finally {
	await browser.close()
}
