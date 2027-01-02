// Splits the end-to-end files over CI machines so that every machine finishes in about the same time.
// Usage: node scripts/e2e/ci.mjs 1/2

import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** Seconds a file took on a macOS runner (27 December 2026). Only a hint: a wrong number costs time, never a test. */
export const SECONDS = {
  accounts: 14,
  'agent-tools': 6,
  agents: 7,
  anywhere: 3,
  'anywhere-shots': 10,
  approvals: 7,
  board: 15,
  broadcast: 17,
  'broadcast-alias': 8,
  budgets: 17,
  chat: 6,
  checkpoints: 21,
  'checkpoints-scope': 12,
  copilot: 10,
  core: 14,
  device: 24,
  dictation: 12,
  'earlier-steps': 25,
  files: 7,
  find: 3,
  flows: 57,
  gaps: 22,
  git: 33,
  'git-diff-view': 5,
  'gone-project': 10,
  'gone-recent': 6,
  handoff: 12,
  'handover-note': 10,
  heats: 9,
  inbox: 9,
  'isolated-setup': 14,
  mcp: 9,
  memory: 4,
  night: 48,
  'narrow-panes': 170,
  onboarding: 10,
  packaged: 1,
  'panes-return': 40,
  'panes-return-starts': 20,
  polish: 10,
  polish2: 10,
  'popover-focus': 8,
  preview: 5,
  'quick-actions': 4,
  reasoning: 8,
  relay: 11,
  schedules: 6,
  servers: 5,
  services: 4,
  settings: 5,
  shortcuts: 6,
  skills: 7,
  spotfix: 18,
  start: 12,
  storage: 18,
  'storage-space': 10,
  tasks: 19,
  themes: 19,
  thread: 8,
  'two-projects': 55,
  video: 63,
  'video-render': 17,
  worktrees: 9,
  world: 17
}

/** Files the ordinary development parts do not run. The packaged part builds Regatta.app before its own file. */
const OUT = new Set(['packaged'])

/** What a file that is not listed counts for. */
const OTHER = 8

const dir = new URL('.', import.meta.url)
const cost = (file) => SECONDS[file] ?? OTHER

/** Longest first. The path breaks ties, so every machine sees the same order. */
export function longestFirst(files) {
  return [...files].sort((a, b) => cost(b) - cost(a) || (a < b ? -1 : 1))
}

/** The files of machine `index` (from 1) out of `count`. Every file goes to exactly one machine. */
export function shardOf(files, index, count) {
  const machines = Array.from({ length: count }, () => ({ seconds: 0, files: [] }))
  for (const file of longestFirst(files)) {
    const next = machines.reduce((least, machine) => (machine.seconds < least.seconds ? machine : least))
    next.files.push(file)
    next.seconds += cost(file)
  }
  return machines[index - 1]?.files ?? []
}

function testFiles() {
  return readdirSync(dir)
    .filter((file) => file.endsWith('.test.mjs'))
    .map((file) => file.replace('.test.mjs', ''))
}

function ciFiles() {
  return testFiles().filter((name) => !OUT.has(name))
}

function main() {
  const present = new Set(testFiles())
  const missing = Object.keys(SECONDS).filter((name) => !present.has(name))
  if (missing.length > 0) {
    console.error(`End-to-end files named in the weights are missing: ${missing.join(', ')}`)
    process.exit(1)
  }
  const match = /^(\d+)\/(\d+)$/.exec(process.argv[2] ?? '')
  if (!match) {
    console.error('Use: node scripts/e2e/ci.mjs <part>/<parts>, for example 1/2')
    process.exit(1)
  }
  const index = Number(match[1])
  const count = Number(match[2])
  const files = shardOf(ciFiles(), index, count)
  if (!Number.isInteger(index) || !Number.isInteger(count) || index < 1 || index > count || files.length === 0) {
    console.error(`No end-to-end files in part ${process.argv[2]}`)
    process.exit(1)
  }
  console.log(files.join(' '))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
