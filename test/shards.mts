// Splits the unit test files over CI machines so that every machine is busy for about the same time.
// `vitest run --shard=1/3` uses it through vitest.config.mts; a plain `vitest run` does not.
//
// Vitest itself deals files out by the hash of their path. A few of our files start hundreds of git processes
// and take minutes, so that often puts the slow ones on one machine.

/** Seconds a file took on a macOS runner (24 December 2026). Only a hint: a wrong number costs time, never a test. */
export const SECONDS: Readonly<Record<string, number>> = {
  'src/main/heats/engine.test.ts': 159,
  'src/main/flows/engine.safety.test.ts': 155,
  'src/main/nightwatch/engine.safety.test.ts': 122,
  'src/main/nightwatch/engine.restart.test.ts': 98,
  'src/main/heats/engine.handoff.test.ts': 95,
  'src/main/heats/trash.test.ts': 85,
  'src/main/gitview.test.ts': 77,
  'src/main/heats/git-ops.safety.test.ts': 54,
  'src/main/nightwatch/engine.review.test.ts': 42,
  'src/main/storage.test.ts': 39,
  'src/main/nightwatch/engine.test.ts': 36,
  'src/main/nightwatch/engine.interleave.test.ts': 34,
  'src/main/heats/engine.judge.test.ts': 23,
  'src/main/checkpoints.safety.test.ts': 18,
  'src/main/spotfix.test.ts': 18,
  'src/main/flows/engine.interleave.test.ts': 17,
  'src/main/heats/engine.interleave.test.ts': 16,
  'src/main/heats/runner.test.ts': 11,
  'src/main/flows/engine.test.ts': 10
}

/** What a file that is not listed counts for. */
const OTHER = 2

/** The files of machine `index` (from 1) out of `count`. Every file goes to exactly one machine. */
export function shardOf(files: readonly string[], index: number, count: number): string[] {
  const cost = (file: string): number => SECONDS[file] ?? OTHER
  const machines = Array.from({ length: count }, () => ({ seconds: 0, files: [] as string[] }))
  // Longest first, each to the machine with the least to do. The path breaks ties, so all machines agree.
  for (const file of [...files].sort((a, b) => cost(b) - cost(a) || (a < b ? -1 : 1))) {
    const next = machines.reduce((least, machine) => (machine.seconds < least.seconds ? machine : least))
    next.files.push(file)
    next.seconds += cost(file)
  }
  return machines[index - 1]?.files ?? []
}
