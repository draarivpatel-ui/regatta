// Counts what Empty trash leaves after ten real heats in the app. This is a measurement walk,
// not the product check: it prints one REG_BRANCHES_COUNT line with the before and after state.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './lib.mjs'

const CART = "it('adds', () => { expect(1).toBe(1) })\n"

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15000 })
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'regatta-branches-count-repo-'))
  git(['init', '-b', 'main'], dir)
  mkdirSync(join(dir, 'test'), { recursive: true })
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'test', 'cart.test.js'), CART)
  writeFileSync(join(dir, 'GUARD.txt'), 'guard\n')
  writeFileSync(join(dir, 'src', 'app.js'), 'export const app = 1\n')
  git(['add', '.'], dir)
  git(['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false', 'commit', '-m', 'first commit'], dir)
  return dir
}

function duKb(path) {
  if (!existsSync(path)) return 0
  return Number(execFileSync('du', ['-sk', path], { encoding: 'utf8' }).split(/\s+/)[0])
}

function namesUnder(path) {
  return existsSync(path) ? readdirSync(path).sort() : []
}

function measure(repo, worktrees) {
  const branches = git(['branch', '--list', 'regatta/*', '--format=%(refname:short)'], repo).split('\n').filter(Boolean).sort()
  const parked = git(['for-each-ref', '--format=%(refname)', 'refs/regatta/discarded'], repo).split('\n').filter(Boolean).sort()
  const registered = git(['worktree', 'list', '--porcelain'], repo).split('\n').filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length)).sort()
  const gitWorktrees = join(repo, '.git', 'worktrees')
  const trash = join(worktrees, '.regatta-trash')
  return {
    rootFolders: namesUnder(worktrees),
    trashEntries: namesUnder(trash),
    branches,
    parkedRefs: parked,
    registeredWorktrees: registered,
    gitWorktreeRecords: namesUnder(gitWorktrees),
    kb: {
      worktrees: duKb(worktrees),
      trash: duKb(trash),
      gitWorktrees: duKb(gitWorktrees),
      gitObjects: duKb(join(repo, '.git', 'objects'))
    }
  }
}

function invoke(win, channel, ...args) {
  return win.evaluate(([name, passed]) => window.regatta.invoke(name, ...passed), [channel, args])
}

async function waitForHeat(win, id) {
  for (let n = 0; n < 180; n++) {
    const heats = await invoke(win, 'heats:list')
    const heat = heats.find((one) => one.id === id)
    if (heat?.status === 'decided') return heat
    if (heat?.status === 'error' || heat?.status === 'cancelled') throw new Error(`heat ${id} ended as ${heat.status}: ${heat.error ?? ''}`)
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`heat ${id} did not finish`)
}

export default async function regBranchesCount() {
  const repoDir = makeRepo()
  const t = await launch('reg-branches-count', { cwd: repoDir, env: { REGATTA_FAKE_DELAY_MS: '300', REGATTA_FAKE_UNIQUE: '1' } })
  const { win } = t

  let results = []
  try {
    await t.step('run and merge ten heats in the real app', async () => {
      for (let n = 1; n <= 10; n++) {
        const started = await invoke(win, 'heats:start', {
          task: `measurement heat ${n}`,
          agents: ['fake', 'fake'],
          checks: [
            { name: 'done', command: 'test -f DONE.txt', kind: 'required' },
            { name: 'guard', command: 'test -f GUARD.txt', kind: 'guard' }
          ],
          setup: '',
          timeLimitMin: 2,
          allowCommands: true
        })
        const decided = await waitForHeat(win, started.id)
        const laneId = decided.decision?.laneIds[0] ?? decided.lanes[0]?.id
        await invoke(win, 'heats:merge', started.id, laneId)
      }
      t.check('ten heats finished and merged', true)
    })

    let before = null
    let after = null
    await t.step('empty the trash through Settings and count what stays', async () => {
      before = measure(repoDir, join(t.world, 'worktrees'))
      await win.keyboard.press('Meta+,')
      await win.waitForSelector('[data-testid=settings-screen]', { timeout: 8000 })

      // The confirm panel in a light theme, then in a dark one, each with the commit counts it shows.
      await win.click('[data-testid=settings-nav-appearance]')
      await win.waitForSelector('[data-testid=theme-daylight]', { timeout: 8000 })
      await win.click('[data-testid=theme-daylight]')
      await win.waitForTimeout(400)
      await win.click('[data-testid=settings-nav-storage]')
      await win.waitForSelector('[data-testid=storage-trash-entry]', { timeout: 30000 })
      await win.waitForFunction((count) => document.querySelectorAll('[data-testid=storage-trash-entry]').length === count, 20, { timeout: 30000 })
      await win.click('[data-testid=storage-empty-trash]')
      await win.waitForSelector('[data-testid=storage-empty-trash-confirm-panel]', { timeout: 8000 })
      await win.locator('[data-testid=storage-empty-trash-confirm-panel]').scrollIntoViewIfNeeded()
      await win.waitForTimeout(300)
      await t.shot('confirm-light')

      await win.click('[data-testid=settings-nav-appearance]')
      await win.waitForSelector('[data-testid=theme-deep]', { timeout: 8000 })
      await win.click('[data-testid=theme-deep]')
      await win.waitForTimeout(400)
      await win.click('[data-testid=settings-nav-storage]')
      await win.waitForSelector('[data-testid=storage-empty-trash]', { timeout: 8000 })
      await win.click('[data-testid=storage-empty-trash]')
      await win.waitForSelector('[data-testid=storage-empty-trash-confirm-panel]', { timeout: 8000 })
      await win.locator('[data-testid=storage-empty-trash-confirm-panel]').scrollIntoViewIfNeeded()
      await win.waitForTimeout(300)
      await t.shot('confirm-dark')

      await win.waitForSelector('[data-testid=storage-empty-trash-unique-summary]', { timeout: 15000 })
      const uniqueSummary = await win.locator('[data-testid=storage-empty-trash-unique-summary]').textContent()
      t.check('the confirm panel says once how many branches hold commits in no other branch or remote', (uniqueSummary ?? '').includes('of these branches hold commits that are in no other branch or remote') && (uniqueSummary ?? '').includes('Regatta keeps those commits under refs/regatta/discarded'), (uniqueSummary ?? '').slice(0, 160))
      const willDelete = await win.locator('[data-testid=storage-empty-trash-will-delete]').textContent()
      t.check('the names in the panel carry no per-branch counts', !(willDelete ?? '').includes('in no other branch or remote'), (willDelete ?? '').slice(0, 120))

      await win.click('[data-testid=storage-empty-trash-confirm]')
      await win.waitForFunction((count) => document.querySelectorAll('[data-testid=storage-empty-trash-outcome]').length === count, 20, { timeout: 120000 })
      await win.waitForTimeout(300)
      await t.shot('outcomes-dark')
      after = measure(repoDir, join(t.world, 'worktrees'))
      console.log(`REG_BRANCHES_COUNT ${JSON.stringify({ before, after })}`)
      t.check('twenty lane branches sat in the trash before emptying', before.branches.length === 20, String(before.branches.length))
      t.check('no regatta branch stays after emptying the trash', after.branches.length === 0, after.branches.join(',').slice(0, 160) || 'none')
      t.check('no trash entry or worktree record stays', after.trashEntries.length === 0 && after.gitWorktreeRecords.length === 0)
      t.check('every commit is parked under refs/regatta/discarded', after.parkedRefs.length >= 20, String(after.parkedRefs.length))
    })
  } finally {
    results = await t.close()
  }
  return results
}
