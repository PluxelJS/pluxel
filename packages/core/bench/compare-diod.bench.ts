import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Bench } from 'tinybench'
import type * as Diod from './vendor/diod/src/index'
import type * as CoreDi from '../src/internal/di/index'

// Execute the compiled benchmark bundle while checking against its source contract.
const diodBundle = new URL('./vendor/diod/dist/index.mjs', import.meta.url)
const { ContainerBuilder }: typeof Diod = await import(diodBundle.href)
const coreBundle = new URL('../dist/bench/index.mjs', import.meta.url)
const { DraftGraph, Runtime }: typeof CoreDi = await import(coreBundle.href)

type BenchCase = {
	id: string
	label: string
	runCoreDi: () => void
	runDiod: () => void
}
type ComparisonRow = {
	id: string
	label: string
	coreOps: number
	diodOps: number
	coreLatencyUs: number
	diodLatencyUs: number
	speedup: number
	winner: 'core-di' | 'diod'
}

const BENCH_TIME_MS = Number(process.env.PLUXEL_DI_BENCH_TIME_MS ?? 500)
const WARMUP_TIME_MS = Number(process.env.PLUXEL_DI_WARMUP_MS ?? 100)
const CHAIN_SIZE = Number(process.env.PLUXEL_DI_CHAIN_SIZE ?? 64)
const STAR_SIZE = Number(process.env.PLUXEL_DI_STAR_SIZE ?? 128)
const BENCH_ROUNDS = Math.max(1, Number(process.env.PLUXEL_DI_BENCH_ROUNDS ?? 1))
type ClassCtor<T = object> = new (...args: any[]) => T
type BenchTask = Bench['tasks'][number]

const namedClass = (name: string, Base?: ClassCtor): ClassCtor => {
	const Ctor = Base ? class extends Base {} : class {}
	Object.defineProperty(Ctor, 'name', { value: name })
	return Ctor
}

const mustCoreBuild = <M>(draft: CoreDi.DraftGraph<M>) => {
	const built = draft.build()
	if (built.ok === true) return built.val
	throw built.err
}

const mustDiodBuild = (builder: Diod.ContainerBuilder) => {
	const built = builder.build({ autowire: false, aliasPolicy: 'error' })
	if (!built.ok) throw built.err
	return built.val
}

const createCoreChain = (count: number) => {
	const ctors = Array.from({ length: count }, (_, i) => namedClass(`CoreChain${i}`))
	const draft = new DraftGraph()
	for (let i = 0; i < ctors.length; i++) {
		const Ctor = ctors[i]!
		draft.put({
			key: Ctor,
			deps: i === 0 ? [] : [ctors[i - 1]!],
			create: (...args) => new Ctor(...args),
		})
	}
	return { draft, ctors, root: ctors[ctors.length - 1]! }
}

const createDiodChain = (count: number) => {
	const ctors = Array.from({ length: count }, (_, i) => namedClass(`DiodChain${i}`))
	const builder = new ContainerBuilder()
	for (let i = 0; i < ctors.length; i++) {
		const Ctor = ctors[i]!
		builder
			.registerAndUse(Ctor)
			.withDependencies(i === 0 ? [] : [ctors[i - 1]!])
			.asSingleton()
	}
	return { builder, ctors, root: ctors[ctors.length - 1]! }
}

const createCoreStar = (count: number) => {
	const Base = namedClass('CoreBase')
	const RootA = namedClass('CoreRootA', Base)
	const RootB = namedClass('CoreRootB', Base)
	const leafs = Array.from({ length: count }, (_, i) => namedClass(`CoreLeaf${i}`))
	const extraLeaf = namedClass('CoreExtraLeaf')
	const draft = new DraftGraph()
	draft.put({ key: RootA, tokens: [Base], create: () => new RootA() })
	for (const Leaf of leafs) {
		draft.put({ key: Leaf, deps: [Base], create: (root) => new Leaf(root) })
	}
	return { draft, Base, RootA, RootB, leafs, extraLeaf }
}

const createDiodStar = (count: number) => {
	const Base = namedClass('DiodBase')
	const RootA = namedClass('DiodRootA', Base)
	const RootB = namedClass('DiodRootB', Base)
	const leafs = Array.from({ length: count }, (_, i) => namedClass(`DiodLeaf${i}`))
	const extraLeaf = namedClass('DiodExtraLeaf')
	const builder = new ContainerBuilder()
	builder.registerAndUse(RootA).withDependencies([]).asSingleton().addAlias(Base)
	for (const Leaf of leafs) {
		builder.registerAndUse(Leaf).withDependencies([Base]).asSingleton()
	}
	return { builder, Base, RootA, RootB, leafs, extraLeaf }
}

const createCases = (): BenchCase[] => {
	const noOpCore = createCoreChain(CHAIN_SIZE)
	mustCoreBuild(noOpCore.draft).commit()

	const noOpDiod = createDiodChain(CHAIN_SIZE)
	mustDiodBuild(noOpDiod.builder)

	const addRemoveCore = createCoreStar(STAR_SIZE)
	mustCoreBuild(addRemoveCore.draft).commit()
	let coreLeafPresent = false

	const addRemoveDiod = createDiodStar(STAR_SIZE)
	mustDiodBuild(addRemoveDiod.builder)
	let diodLeafPresent = false

	const replaceCore = createCoreStar(STAR_SIZE)
	mustCoreBuild(replaceCore.draft).commit()
	let coreCurrentRoot = replaceCore.RootA

	const replaceDiod = createDiodStar(STAR_SIZE)
	mustDiodBuild(replaceDiod.builder)
	let diodCurrentRoot = replaceDiod.RootA

	const sameSlotCore = createCoreStar(STAR_SIZE)
	mustCoreBuild(sameSlotCore.draft).commit()
	let coreImplementation = sameSlotCore.RootA

	const sameSlotDiod = createDiodStar(STAR_SIZE)
	mustDiodBuild(sameSlotDiod.builder)
	let diodImplementation = sameSlotDiod.RootA

	const resolveCore = createCoreStar(STAR_SIZE)
	mustCoreBuild(resolveCore.draft).commit()
	const resolveCoreRuntime = new Runtime(resolveCore.draft.graph, resolveCore.draft.instances)
	resolveCoreRuntime.ensureByKey(resolveCore.draft.graph.resolve(resolveCore.Base)!)

	const resolveDiod = createDiodStar(STAR_SIZE)
	const resolveDiodContainer = mustDiodBuild(resolveDiod.builder)
	resolveDiodContainer.get(resolveDiod.Base)

	return [
		{
			id: 'cold-full-build-chain',
			label: `Cold full build chain x${CHAIN_SIZE}`,
			runCoreDi: () => {
				const { draft } = createCoreChain(CHAIN_SIZE)
				mustCoreBuild(draft).commit()
			},
			runDiod: () => {
				const { builder } = createDiodChain(CHAIN_SIZE)
				mustDiodBuild(builder)
			},
		},
		{
			id: 'cold-build-and-first-resolve-chain',
			label: `Cold build + first resolve chain x${CHAIN_SIZE}`,
			runCoreDi: () => {
				const { draft, root } = createCoreChain(CHAIN_SIZE)
				const built = mustCoreBuild(draft)
				built.commit()
				new Runtime(draft.graph, draft.instances).ensureByKey(root)
			},
			runDiod: () => {
				const { builder, root } = createDiodChain(CHAIN_SIZE)
				mustDiodBuild(builder).get(root)
			},
		},
		{
			id: 'hot-noop-build-chain',
			label: `Hot no-op build chain x${CHAIN_SIZE}`,
			runCoreDi: () => {
				mustCoreBuild(noOpCore.draft).commit()
			},
			runDiod: () => {
				mustDiodBuild(noOpDiod.builder)
			},
		},
		{
			id: 'hot-add-remove-leaf-star',
			label: `Hot add/remove leaf star x${STAR_SIZE}`,
			runCoreDi: () => {
				if (!coreLeafPresent) {
					addRemoveCore.draft.put({
						key: addRemoveCore.extraLeaf,
						deps: [addRemoveCore.Base],
						create: (root) => new addRemoveCore.extraLeaf(root),
					})
				} else addRemoveCore.draft.remove(addRemoveCore.extraLeaf)
				mustCoreBuild(addRemoveCore.draft).commit()
				coreLeafPresent = !coreLeafPresent
			},
			runDiod: () => {
				if (!diodLeafPresent) {
					addRemoveDiod.builder
						.registerAndUse(addRemoveDiod.extraLeaf)
						.withDependencies([addRemoveDiod.Base])
						.asSingleton()
				} else addRemoveDiod.builder.unregister(addRemoveDiod.extraLeaf)
				mustDiodBuild(addRemoveDiod.builder)
				diodLeafPresent = !diodLeafPresent
			},
		},
		{
			id: 'hot-retarget-base-star',
			label: `Hot base retarget star x${STAR_SIZE}`,
			runCoreDi: () => {
				const nextRoot =
					coreCurrentRoot === replaceCore.RootA ? replaceCore.RootB : replaceCore.RootA
				replaceCore.draft.remove(coreCurrentRoot)
				replaceCore.draft.put({
					key: nextRoot,
					tokens: [replaceCore.Base],
					create: () => new nextRoot(),
				})
				mustCoreBuild(replaceCore.draft).commit()
				coreCurrentRoot = nextRoot
			},
			runDiod: () => {
				const nextRoot =
					diodCurrentRoot === replaceDiod.RootA ? replaceDiod.RootB : replaceDiod.RootA
				replaceDiod.builder.unregister(diodCurrentRoot)
				replaceDiod.builder
					.registerAndUse(nextRoot)
					.withDependencies([])
					.asSingleton()
					.addAlias(replaceDiod.Base)
				mustDiodBuild(replaceDiod.builder)
				diodCurrentRoot = nextRoot
			},
		},
		{
			id: 'hot-replace-same-slot-star',
			label: `Hot replace implementation in the same slot x${STAR_SIZE}`,
			runCoreDi: () => {
				const nextRoot =
					coreImplementation === sameSlotCore.RootA ? sameSlotCore.RootB : sameSlotCore.RootA
				sameSlotCore.draft.put({
					key: sameSlotCore.RootA,
					tokens: [sameSlotCore.Base],
					create: () => new nextRoot(),
				})
				mustCoreBuild(sameSlotCore.draft).commit()
				coreImplementation = nextRoot
			},
			runDiod: () => {
				const nextRoot =
					diodImplementation === sameSlotDiod.RootA ? sameSlotDiod.RootB : sameSlotDiod.RootA
				sameSlotDiod.builder.unregister(sameSlotDiod.RootA)
				sameSlotDiod.builder
					.register(sameSlotDiod.RootA)
					.useClass(nextRoot)
					.withDependencies([])
					.asSingleton()
					.addAlias(sameSlotDiod.Base)
				mustDiodBuild(sameSlotDiod.builder)
				diodImplementation = nextRoot
			},
		},
		{
			id: 'hot-resolve-base-singleton',
			label: `Hot resolve base singleton star x${STAR_SIZE}`,
			runCoreDi: () => {
				resolveCoreRuntime.ensureByKey(resolveCore.draft.graph.resolve(resolveCore.Base)!)
			},
			runDiod: () => {
				resolveDiodContainer.get(resolveDiod.Base)
			},
		},
	]
}

const median = (values: readonly number[]): number => {
	if (values.length === 0) return Number.NaN
	const sorted = [...values].sort((a, b) => a - b)
	const mid = Math.floor(sorted.length / 2)
	return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!
}

const taskPeriod = (task: BenchTask | undefined): number => {
	const result = task?.result
	if (!result || !('period' in result) || !Number.isFinite(result.period) || result.period <= 0) {
		const cause = result && 'error' in result ? result.error : undefined
		throw new Error(`No valid timing for ${task?.name ?? 'unknown benchmark'}`, { cause })
	}
	return result.period
}

const runRound = async (): Promise<ComparisonRow[]> => {
	const bench = new Bench({
		time: BENCH_TIME_MS,
		warmupTime: WARMUP_TIME_MS,
	})
	const cases = createCases()
	for (const testCase of cases) {
		bench.add(`${testCase.id}:core-di`, testCase.runCoreDi)
		bench.add(`${testCase.id}:diod`, testCase.runDiod)
	}

	await bench.run()

	const taskMap = new Map(bench.tasks.map((task) => [task.name, task]))
	return cases.map((testCase) => {
		const coreTask = taskMap.get(`${testCase.id}:core-di`)
		const diodTask = taskMap.get(`${testCase.id}:diod`)
		const corePeriod = taskPeriod(coreTask)
		const diodPeriod = taskPeriod(diodTask)
		const coreHz = 1_000 / corePeriod
		const diodHz = 1_000 / diodPeriod
		const coreLatencyUs = corePeriod * 1_000
		const diodLatencyUs = diodPeriod * 1_000
		const speedup = coreHz / diodHz
		return {
			id: testCase.id,
			label: testCase.label,
			coreOps: coreHz,
			diodOps: diodHz,
			coreLatencyUs,
			diodLatencyUs,
			speedup,
			winner: speedup >= 1 ? 'core-di' : 'diod',
		}
	})
}

const rounds: ComparisonRow[][] = []
for (let round = 0; round < BENCH_ROUNDS; round++) rounds.push(await runRound())

const comparison = rounds[0]!.map((row, index) => {
	const samples = rounds.map((round) => round[index]!)
	const coreOps = median(samples.map((sample) => sample.coreOps))
	const diodOps = median(samples.map((sample) => sample.diodOps))
	const coreLatencyUs = median(samples.map((sample) => sample.coreLatencyUs))
	const diodLatencyUs = median(samples.map((sample) => sample.diodLatencyUs))
	const speedup = coreOps / diodOps
	return {
		id: row.id,
		label: row.label,
		coreOps,
		diodOps,
		coreLatencyUs,
		diodLatencyUs,
		speedup,
		winner: speedup >= 1 ? 'core-di' : 'diod',
		rounds: samples,
	}
})

const table = comparison.map((row) => ({
	Scenario: row.label,
	'core-di ops/s': row.coreOps.toFixed(0),
	'diod ops/s': row.diodOps.toFixed(0),
	'core-di us/op': row.coreLatencyUs.toFixed(2),
	'diod us/op': row.diodLatencyUs.toFixed(2),
	Speedup:
		row.speedup >= 1 ? `${row.speedup.toFixed(2)}x` : `${(1 / row.speedup).toFixed(2)}x slower`,
	Winner: row.winner,
}))

console.table(table)

const benchmarksDir = process.env.PLUXEL_DI_BENCH_OUTPUT_DIR
	? pathToFileURL(`${path.resolve(process.env.PLUXEL_DI_BENCH_OUTPUT_DIR)}${path.sep}`)
	: new URL('../.bench-results/di/', import.meta.url)
mkdirSync(fileURLToPath(benchmarksDir), { recursive: true })

const jsonReport = {
	recordedAt: new Date().toISOString(),
	runtime: {
		name: process.release.name,
		version: process.version,
	},
	options: {
		timeMs: BENCH_TIME_MS,
		warmupTimeMs: WARMUP_TIME_MS,
		rounds: BENCH_ROUNDS,
		chainSize: CHAIN_SIZE,
		starSize: STAR_SIZE,
	},
	rows: comparison,
}

const markdown = [
	'# core-di vs diod benchmark',
	'',
	`- Runtime: ${process.release.name} ${process.version}`,
	`- Time per task: ${BENCH_TIME_MS}ms`,
	`- Warmup per task: ${WARMUP_TIME_MS}ms`,
	`- Rounds (median): ${BENCH_ROUNDS}`,
	`- Chain size: ${CHAIN_SIZE}`,
	`- Star size: ${STAR_SIZE}`,
	'',
	'| Scenario | core-di ops/s | diod ops/s | core-di us/op | diod us/op | Speedup | Winner |',
	'| --- | ---: | ---: | ---: | ---: | ---: | --- |',
	...comparison.map(
		(row) =>
			`| ${row.label} | ${row.coreOps.toFixed(0)} | ${row.diodOps.toFixed(0)} | ${row.coreLatencyUs.toFixed(2)} | ${row.diodLatencyUs.toFixed(2)} | ${row.speedup.toFixed(2)}x | ${row.winner} |`,
	),
	'',
].join('\n')

writeFileSync(new URL('di-kernel-vs-diod.json', benchmarksDir), JSON.stringify(jsonReport, null, 2))
writeFileSync(new URL('di-kernel-vs-diod.md', benchmarksDir), markdown, 'utf8')
