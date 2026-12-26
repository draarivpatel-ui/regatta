import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cleanEnv } from './env'
import { runSearch } from './search'

const roots: string[] = []

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'regatta-search-'))
  roots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
})

/** Hides rg so the git grep or node fallback engine is picked. */
const noRgEnv = {
  ...Object.fromEntries(Object.entries(cleanEnv(process.env)).filter(([key]) => key.toUpperCase() !== 'PATH')),
  PATH: '/nonexistent'
}

function toolPath(tool: string): string | null {
  try {
    return execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', [tool], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim().split(/\r?\n/)[0] || null
  } catch {
    return null
  }
}

const gitPath = toolPath('git')
const rgPath = toolPath('rg')

describe('runSearch: node fallback', () => {
  it('finds literal text with regex characters and skips node_modules', async () => {
    const root = makeRoot()
    writeFileSync(join(root, 'a.txt'), 'log a.b(c) here\n')
    writeFileSync(join(root, 'b.txt'), 'log axbx here\n')
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(root, 'node_modules', 'pkg', 'skip.txt'), 'a.b(c)\n')
    const result = await runSearch(root, { text: 'a.b(c)' }, noRgEnv)
    expect(result.engine).toBe('node')
    expect(result.truncated).toBe(false)
    expect(result.matches).toHaveLength(1)
    expect(result.matches[0]).toEqual({ path: 'a.txt', line: 1, column: 5, text: 'log a.b(c) here' })
  })

  it('treats the query as a pattern when regex is on', async () => {
    const root = makeRoot()
    writeFileSync(join(root, 'codes.txt'), 'error code 404\nerror code 418\nnothing here\n')
    const result = await runSearch(root, { text: 'code 4\\d\\d', regex: true }, noRgEnv)
    expect(result.engine).toBe('node')
    expect(result.matches.map((m) => m.line)).toEqual([1, 2])
    expect(result.matches[0]).toMatchObject({ path: 'codes.txt', column: 7 })
  })

  it('respects case sensitivity both ways', async () => {
    const root = makeRoot()
    writeFileSync(join(root, 'hello.txt'), 'Hello World\n')
    const loose = await runSearch(root, { text: 'hello' }, noRgEnv)
    expect(loose.matches).toHaveLength(1)
    const strict = await runSearch(root, { text: 'hello', caseSensitive: true }, noRgEnv)
    expect(strict.matches).toHaveLength(0)
    const exact = await runSearch(root, { text: 'Hello', caseSensitive: true }, noRgEnv)
    expect(exact.matches).toHaveLength(1)
  })

  it('reports all matches when the count equals the limit', async () => {
    const root = makeRoot()
    writeFileSync(join(root, 'two.txt'), 'needle one\nneedle two\n')
    const result = await runSearch(root, { text: 'needle', limit: 2 }, noRgEnv)
    expect(result.truncated).toBe(false)
    expect(result.matches.map((m) => m.line)).toEqual([1, 2])
  })

  it('stops at the limit and reports truncated', async () => {
    const root = makeRoot()
    writeFileSync(join(root, 'many.txt'), 'needle one\nneedle two\nneedle three\n')
    const result = await runSearch(root, { text: 'needle', limit: 2 }, noRgEnv)
    expect(result.truncated).toBe(true)
    expect(result.matches.map((m) => m.line)).toEqual([1, 2])
  })

  it('skips binary files and files over 1 MB', async () => {
    const root = makeRoot()
    writeFileSync(join(root, 'bin.dat'), Buffer.concat([Buffer.from('needle'), Buffer.from([0, 1, 2])]))
    writeFileSync(join(root, 'big.txt'), Buffer.concat([Buffer.alloc(1024 * 1024 + 1, 'x'), Buffer.from('needle')]))
    writeFileSync(join(root, 'text.txt'), 'needle\n')
    const result = await runSearch(root, { text: 'needle' }, noRgEnv)
    expect(result.matches).toHaveLength(1)
    expect(result.matches[0]?.path).toBe('text.txt')
  })

  it.each([
    ['an empty file', '', []],
    ['a final newline', 'one\n', []],
    ['a blank last line', 'one\n\n', [2]],
    ['only a newline', '\n', [1]],
    ['a blank line and no final newline', 'one\n\ntwo', [2]]
  ])('finds only real blank lines in %s', async (_name, text, lines) => {
    for (const content of [text, text.replaceAll('\n', '\r\n')]) {
      const root = makeRoot()
      writeFileSync(join(root, 'one.txt'), content)
      const result = await runSearch(root, { text: '^$', regex: true, limit: 1 }, noRgEnv)
      expect(result.engine).toBe('node')
      expect(result.matches.map((m) => m.line)).toEqual(lines)
      expect(result.truncated).toBe(false)
    }
  })

  it('finds the last line of a file with and without a final newline', async () => {
    const root = makeRoot()
    writeFileSync(join(root, 'a.txt'), 'one\ntwo')
    writeFileSync(join(root, 'b.txt'), 'one\ntwo\n')
    const result = await runSearch(root, { text: 'two' }, noRgEnv)
    expect(result.matches.map((m) => [m.path, m.line])).toEqual([['a.txt', 2], ['b.txt', 2]])
  })

  it('returns no matches for an empty query', async () => {
    const root = makeRoot()
    writeFileSync(join(root, 'a.txt'), 'needle\n')
    const result = await runSearch(root, { text: '' }, noRgEnv)
    expect(result.matches).toEqual([])
    expect(result.truncated).toBe(false)
  })
})

describe('runSearch: git grep', () => {
  describe('with git on PATH and rg hidden', () => {
    function gitOnlyEnv(): Record<string, string> {
      if (!gitPath) throw new Error('Git is required for the git-grep tests')
      const bin = makeRoot()
      symlinkSync(gitPath, join(bin, process.platform === 'win32' ? 'git.exe' : 'git'), 'file')
      return { ...noRgEnv, PATH: bin }
    }

    it('searches a git repository', async () => {
      const root = makeRoot()
      execFileSync('git', ['init', '-q'], { cwd: root })
      mkdirSync(join(root, 'src'), { recursive: true })
      writeFileSync(join(root, 'src', 'app.ts'), 'const answer = 42\n')
      execFileSync('git', ['add', '-A'], { cwd: root })
      execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: root })
      const result = await runSearch(root, { text: 'answer' }, gitOnlyEnv())
      expect(result.engine).toBe('git-grep')
      expect(result.truncated).toBe(false)
      expect(result.matches).toHaveLength(1)
      expect(result.matches[0]).toEqual({ path: 'src/app.ts', line: 1, column: 7, text: 'const answer = 42' })
    })

    it('takes the path from git, not from text that looks like a position', async () => {
      const root = makeRoot()
      execFileSync('git', ['init', '-q'], { cwd: root })
      writeFileSync(join(root, 'log.txt'), 'first\nerror at src/app.ts:12:34: needle\n')
      writeFileSync(join(root, 'caf\u00e9.txt'), 'needle\n')
      const result = await runSearch(root, { text: 'needle' }, gitOnlyEnv())
      expect(result.engine).toBe('git-grep')
      expect(result.matches).toEqual([
        { path: 'caf\u00e9.txt', line: 1, column: 1, text: 'needle' },
        { path: 'log.txt', line: 2, column: 28, text: 'error at src/app.ts:12:34: needle' }
      ])
    })

    it('reads a pattern the way the other engines do', async () => {
      const root = makeRoot()
      execFileSync('git', ['init', '-q'], { cwd: root })
      writeFileSync(join(root, 'codes.txt'), 'foo\nbar 404\nbaz\n')
      const result = await runSearch(root, { text: 'foo|\\d+', regex: true }, gitOnlyEnv())
      expect(result.engine).toBe('git-grep')
      expect(result.matches.map((m) => m.line)).toEqual([1, 2])
    })

    it('keeps a line break in a file name as part of the name', async () => {
      const root = makeRoot()
      execFileSync('git', ['init', '-q'], { cwd: root })
      writeFileSync(join(root, 'line\nbreak.txt'), 'needle\n')
      const result = await runSearch(root, { text: 'needle' }, gitOnlyEnv())
      expect(result.engine).toBe('git-grep')
      expect(result.matches).toEqual([{ path: 'line\nbreak.txt', line: 1, column: 1, text: 'needle' }])
    })

    it('finds untracked files but skips ignored files and node_modules', async () => {
      const root = makeRoot()
      execFileSync('git', ['init', '-q'], { cwd: root })
      writeFileSync(join(root, '.gitignore'), 'ignored.ts\n')
      writeFileSync(join(root, 'new.ts'), 'const needle = 1\n')
      writeFileSync(join(root, 'ignored.ts'), 'const needle = 2\n')
      for (const dir of ['node_modules', join('src', 'node_modules')]) {
        mkdirSync(join(root, dir), { recursive: true })
        writeFileSync(join(root, dir, 'dependency.ts'), 'const needle = 3\n')
      }

      const result = await runSearch(root, { text: 'needle', limit: 1 }, gitOnlyEnv())
      expect(result.engine).toBe('git-grep')
      expect(result.truncated).toBe(false)
      expect(result.matches).toEqual([{ path: 'new.ts', line: 1, column: 7, text: 'const needle = 1' }])
    })

    it('strips git routing variables from the environment before running git grep', async () => {
      const root = makeRoot()
      const decoy = makeRoot()
      for (const [dir, file, line] of [
        [root, 'in-root.ts', 'const targetNeedle = 1\n'],
        [decoy, 'in-decoy.ts', 'const targetNeedle = 2\n']
      ] as const) {
        execFileSync('git', ['init', '-q'], { cwd: dir })
        writeFileSync(join(dir, file), line)
        execFileSync('git', ['add', '-A'], { cwd: dir })
        execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd: dir })
      }
      const env = {
        ...gitOnlyEnv(),
        GIT_DIR: join(decoy, '.git'),
        GIT_WORK_TREE: decoy
      }
      const result = await runSearch(root, { text: 'targetNeedle' }, env)
      expect(result.engine).toBe('git-grep')
      expect(result.matches.map((m) => m.path)).toEqual(['in-root.ts'])
    })
  })
})

describe('runSearch: rg', () => {
  describe.skipIf(rgPath === null)('with rg on PATH', () => {
    it('uses rg in a plain folder', async () => {
      const root = makeRoot()
      writeFileSync(join(root, 'a.txt'), 'needle in rg land\n')
      const result = await runSearch(root, { text: 'needle' }, { ...noRgEnv, PATH: dirname(rgPath!) })
      expect(result.engine).toBe('rg')
      expect(result.matches).toHaveLength(1)
      expect(result.matches[0]).toEqual({ path: 'a.txt', line: 1, column: 1, text: 'needle in rg land' })
    })
  })
})

it('reports an invalid pattern even in an empty folder without git or rg', async () => {
  await expect(runSearch(makeRoot(), { text: '[', regex: true }, noRgEnv)).rejects.toThrow(/regular expression/i)
})
