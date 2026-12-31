import {
	createDiskFixture,
	createMemoryFixture,
	type FixtureFileTree,
	type TestFixture,
} from '@pluxel/test/fixtures'
import * as fixturesModule from '@pluxel/test/fixtures'

type Equal<Left, Right> =
	(<T>() => T extends Left ? 1 : 2) extends <T>() => T extends Right ? 1 : 2 ? true : false
type Assert<Value extends true> = Value

function fileOperations(fixture: TestFixture) {
	const path = fixture.getPath('value.txt')
	fixture.fs.readFile(path, (_error, value) => {
		type BufferCallback = Assert<Equal<typeof value, Buffer | undefined>>
		void (null as unknown as BufferCallback)
	})
	fixture.fs.readFile(path, 'utf8', (_error, value) => {
		type StringCallback = Assert<Equal<typeof value, string | undefined>>
		void (null as unknown as StringCallback)
	})
	fixture.fs.writeFile(path, 'value', (_error) => {})
	fixture.fs.writeFile(path, 'value', 'utf8', (_error) => {})
	const write: Promise<void> = fixture.fsp.writeFile(path, 'value')
	const readString: Promise<string> = fixture.fsp.readFile(path, 'utf8')
	const readStringObj: Promise<string> = fixture.fsp.readFile(path, { encoding: 'utf8' })
	const readBuffer: Promise<Buffer> = fixture.fsp.readFile(path)
	const readBufferNull: Promise<Buffer> = fixture.fsp.readFile(path, { encoding: null })
	const readSyncString: string = fixture.fs.readFileSync(path, 'utf8')
	const readSyncStringObj: string = fixture.fs.readFileSync(path, { encoding: 'utf8' })
	const readSyncBuffer: Buffer = fixture.fs.readFileSync(path)
	const readSyncBufferNull: Buffer = fixture.fs.readFileSync(path, { encoding: null })
	const closed: Promise<void> = fixture.close()
	const asyncDisposable: AsyncDisposable = fixture
	// @ts-expect-error Internal vendor vfs is not part of the public TestFixture contract.
	void fixture.vfs
	type NoContractExportsOnFixtures = Assert<
		'assertContractExports' extends keyof typeof fixturesModule ? false : true
	>
	void (null as unknown as NoContractExportsOnFixtures)
	// @ts-expect-error Callback fs is not the upstream Promise fs API.
	fixture.fs.readFile(path, 'utf8')
	// @ts-expect-error Writes must have a callback; Promise operations use fsp.
	fixture.fs.writeFile(path, 'value')
	// @ts-expect-error Explicit options do not make the callback optional.
	fixture.fs.writeFile(path, 'value', 'utf8')
	return {
		write,
		readString,
		readStringObj,
		readBuffer,
		readBufferNull,
		readSyncString,
		readSyncStringObj,
		readSyncBuffer,
		readSyncBufferNull,
		closed,
		asyncDisposable,
	}
}

function options() {
	const tree: FixtureFileTree = {
		'a.txt': 'hello',
		nested: { 'b.txt': Buffer.from('world') },
	}
	void createMemoryFixture(tree)
	// @ts-expect-error Memory fixtures own their temporary directory.
	createMemoryFixture({}, { tempDir: '/tmp/custom' })
	// @ts-expect-error Memory fixtures own their filesystem.
	createMemoryFixture({}, { fs: {} })
	// @ts-expect-error Disk fixtures always use native fs.
	createDiskFixture({}, { fs: {} })
	createDiskFixture({}, { tempDir: '/tmp/custom' })
}
void fileOperations
void options
