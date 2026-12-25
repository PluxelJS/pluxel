import { execFile } from 'node:child_process'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

it('owns startup failure cleanup and rejects conflicting production configuration', async () => {
	const root = await mkdtemp(resolve(tmpdir(), 'pluxel-vite-run-'))
	const entry = new URL('../dist/index.mjs', import.meta.url).href
	const runEntry = new URL('../dist/run.mjs', import.meta.url).href
	const sourceShell = new URL('../../workbench/dist/vite.mjs', import.meta.url).href
	const writeConfig = (file: string, expression: string, extra = '', rootLine = '') =>
		writeFile(
			resolve(root, file),
			`import {hostVite} from ${JSON.stringify(entry)}; ${extra}; export default {${rootLine}logLevel:'silent',plugins:${expression}}`,
		)
	try {
		await symlink(
			resolve(import.meta.dirname, '../node_modules'),
			resolve(root, 'node_modules'),
			'dir',
		)
		await Promise.all([
			writeFile(
				resolve(root, 'app.mjs'),
				"export default () => ({plugins:[],document: 'session'})",
			),
			writeFile(
				resolve(root, 'app-fail.mjs'),
				'export default () => ({plugins:[],document: "session",prepare({host}){host.ctx.effects.defer(()=>console.log("DRAINED"));throw new Error("STARTUP_REJECTED")}})',
			),
			writeConfig('vite.config.mjs', '[hostVite({entry:"app.mjs"})]'),
			writeConfig('vite.config.empty.mjs', '[]'),
			writeConfig(
				'vite.config.dup.mjs',
				'[hostVite({entry:"app.mjs"}),hostVite({entry:"app.mjs"})]',
			),
			writeConfig('vite.config.scripts.mjs', '[hostVite({entry:"app.mjs",scripts:true})]'),
			writeConfig(
				'vite.config.shell.mjs',
				'[hostVite({entry:"app.mjs"}),workbenchSourceShell({entry:"browser.tsx"})]',
				`import {workbenchSourceShell} from ${JSON.stringify(sourceShell)}`,
			),
			writeConfig(
				'vite.config.root.mjs',
				'[hostVite({entry:"app.mjs"})]',
				'',
				`root:${JSON.stringify(tmpdir())},`,
			),
			writeConfig('vite.config.fail.mjs', '[hostVite({entry:"app-fail.mjs"})]'),
		])

		// Reject non-production NODE_ENV in its own process so process.env is genuinely development.
		await expect(
			promisify(execFile)(
				process.execPath,
				[
					'--input-type=module',
					'-e',
					`const {runViteApplication}=await import(${JSON.stringify(runEntry)}); await runViteApplication(${JSON.stringify({ root, configFile: 'vite.config.mjs' })})`,
				],
				{ env: { ...process.env, NODE_ENV: 'development' }, timeout: 12000 },
			),
		).rejects.toThrow('fresh NODE_ENV=production')

		// Batch the valid startup, stateless config rejections, and startup-failure drain into one production process.
		const result = await promisify(execFile)(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`import assert from 'node:assert/strict';
const {runViteApplication}=await import(${JSON.stringify(runEntry)});
const root=${JSON.stringify(root)};
const session=await runViteApplication({root,configFile:'vite.config.mjs'});
await session[Symbol.asyncDispose]();
await session.close();
console.log('CLOSED');
await assert.rejects(()=>runViteApplication({root,configFile:'vite.config.mjs',runtime:'node'}),/unsupported runtime/);
await assert.rejects(()=>runViteApplication({root:'.',configFile:'vite.config.mjs'}),/root must be absolute/);
await assert.rejects(()=>runViteApplication({root,configFile:'vite.config.empty.mjs'}),/exactly one hostVite\\(\\)/);
await assert.rejects(()=>runViteApplication({root,configFile:'vite.config.dup.mjs'}),/exactly one hostVite\\(\\)|environment is owned by hostVite/);
await assert.rejects(()=>runViteApplication({root,configFile:'vite.config.scripts.mjs'}),/scripts is available only in development/);
await assert.rejects(()=>runViteApplication({root,configFile:'vite.config.shell.mjs'}),/source Shell is available only in development/);
await assert.rejects(()=>runViteApplication({root,configFile:'vite.config.root.mjs'}),/conflicts with the execution root/);
await assert.rejects(()=>runViteApplication({root,configFile:'vite.config.fail.mjs'}),/STARTUP_REJECTED/);
console.log('ALL_CHECKS_PASSED');`,
			],
			{ env: { ...process.env, NODE_ENV: 'production' }, timeout: 30000 },
		)
		expect(result.stdout).toContain('CLOSED')
		expect(result.stdout).toContain('DRAINED')
		expect(result.stdout).toContain('ALL_CHECKS_PASSED')
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 60000)

it('reports Host and plugin shutdown failures while draining remaining resources', async () => {
	const root = await mkdtemp(resolve(tmpdir(), 'pluxel-vite-shutdown-'))
	try {
		await symlink(
			resolve(import.meta.dirname, '../node_modules'),
			resolve(root, 'node_modules'),
			'dir',
		)
		await writeFile(
			resolve(root, 'vite.config.mjs'),
			`import {hostVite} from ${JSON.stringify(new URL('../dist/index.mjs', import.meta.url).href)};
export default {logLevel:'silent',plugins:[hostVite({entry:'app.mjs'}),{
 name:'test:shutdown-failure',applyToEnvironment(environment){return environment.name==='pluxel'},
 closeBundle(){console.log('PLUGIN_DRAINED');throw new Error('PLUGIN_CLOSE_FAILED')}
},{
 name:'test:sequential-cleanup',applyToEnvironment(environment){return environment.name==='pluxel'},
 closeBundle:{sequential:true,async handler(){await new Promise(resolve=>setTimeout(resolve,5));console.log('SEQUENTIAL_DRAINED')}}
}]}`,
		)
		await writeFile(
			resolve(root, 'app.mjs'),
			`
export default (startup)=>({plugins:[],document: 'session',prepare({host}){
 host.ctx.effects.defer(()=>console.log('HOST_DRAINED_AFTER_FAILURE'));
 host.ctx.effects.defer(()=>{console.log('HOST_DRAINED_FAILURE');throw new Error('HOST_CLOSE_FAILED')});
 if(startup.env.FAIL_STARTUP==='yes')throw new Error('STARTUP_FAILED');
}})`,
		)
		for (const failStartup of [false, true]) {
			const result = await promisify(execFile)(
				process.execPath,
				[
					'--input-type=module',
					'-e',
					`import assert from 'node:assert/strict';
const {runViteApplication}=await import(${JSON.stringify(new URL('../dist/run.mjs', import.meta.url).href)});
const flatten=(error)=>[error,...(error instanceof AggregateError?error.errors.flatMap(flatten):[])];
let session;let failure;
try{session=await runViteApplication({root:${JSON.stringify(root)},configFile:'vite.config.mjs'});await session.close()}catch(error){failure=error}
assert(failure instanceof AggregateError);
assert.strictEqual(failure.cause,failure.errors[0]);
const messages=flatten(failure).map(error=>error.message);
assert(messages.includes('HOST_CLOSE_FAILED'),messages.join(';'));
assert(messages.includes('PLUGIN_CLOSE_FAILED'),messages.join(';'));
if(${failStartup})assert(messages.includes('STARTUP_FAILED'),messages.join(';'));
else{assert(session);await assert.rejects(session.close(),error=>error===failure)}
await new Promise(resolve=>setTimeout(resolve,5));
assert.deepEqual(process.getActiveResourcesInfo().filter(name=>['FSEventWrap','FSWatcher','StatWatcher','TCPServerWrap'].includes(name)),[]);
console.log('SHUTDOWN_FAILURE_OBSERVED');`,
				],
				{
					env: { ...process.env, NODE_ENV: 'production', FAIL_STARTUP: failStartup ? 'yes' : 'no' },
					timeout: 12000,
				},
			)
			expect(result.stdout).toContain('HOST_DRAINED_AFTER_FAILURE')
			expect(result.stdout).toContain('PLUGIN_DRAINED')
			expect(result.stdout).toContain('SEQUENTIAL_DRAINED')
			expect(result.stdout).toContain('SHUTDOWN_FAILURE_OBSERVED')
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 30000)

it.each(['abort', 'close'] as const)(
	'keeps %s ownership when options change during async configuration',
	async (action) => {
		const root = await mkdtemp(resolve(tmpdir(), 'pluxel-vite-startup-abort-'))
		try {
			await symlink(
				resolve(import.meta.dirname, '../node_modules'),
				resolve(root, 'node_modules'),
				'dir',
			)
			await writeFile(
				resolve(root, 'vite.config.mjs'),
				`import {hostVite} from ${JSON.stringify(new URL('../dist/index.mjs', import.meta.url).href)};
const options={entry:'app.mjs',scripts:false};const plugins=hostVite(options);
await new Promise(resolve=>setTimeout(resolve,40));
options.entry='missing-app.mjs';options.scripts=true;
export default {logLevel:'silent',plugins}`,
			)
			await writeFile(
				resolve(root, 'app.mjs'),
				`
if(process.env.SHOULD_EVALUATE!=='yes')throw new Error('ABORTED_APPLICATION_EVALUATED');
export default()=>({plugins:[],document: 'session',prepare({host}){host.ctx.effects.defer(()=>console.log('APP_DRAINED'))}})`,
			)
			const result = await promisify(execFile)(
				process.execPath,
				[
					'--input-type=module',
					'-e',
					`import assert from 'node:assert/strict';import {getEventListeners} from 'node:events';
const {runViteApplication}=await import(${JSON.stringify(new URL('../dist/run.mjs', import.meta.url).href)});
const abort=new AbortController();const reason=new Error('STARTUP_ABORTED');
const replacement=new AbortController();
const options={root:${JSON.stringify(root)},configFile:'vite.config.mjs',signal:abort.signal};
const starting=runViteApplication(options);
options.root='/not-the-startup-root';options.configFile='missing-config.mjs';options.signal=replacement.signal;
if(${action === 'abort'}){setTimeout(()=>abort.abort(reason),5);await assert.rejects(starting,error=>error===reason)}
else{const session=await starting;await session.close()}
assert.deepEqual(getEventListeners(abort.signal,'abort'),[]);
assert.deepEqual(getEventListeners(replacement.signal,'abort'),[]);
await new Promise(resolve=>setTimeout(resolve,5));
assert.deepEqual(process.getActiveResourcesInfo().filter(name=>['FSEventWrap','FSWatcher','StatWatcher','TCPServerWrap'].includes(name)),[]);
console.log('OPTIONS_OWNER_DRAINED');`,
				],
				{
					env: {
						...process.env,
						NODE_ENV: 'production',
						SHOULD_EVALUATE: action === 'close' ? 'yes' : 'no',
					},
					timeout: 12000,
				},
			)
			expect(result.stdout).toContain('OPTIONS_OWNER_DRAINED')
			expect(result.stdout.includes('APP_DRAINED')).toBe(action === 'close')
		} finally {
			await rm(root, { recursive: true, force: true })
		}
	},
	15000,
)
