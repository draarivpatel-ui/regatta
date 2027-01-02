import { expect, it, vi } from 'vitest'
import { copilotVersionProblem, oneAtATime } from './agents'

it('gives a call that comes while the task runs the same answer, and runs again after that', async () => {
  let done = (_: string): void => undefined
  const task = vi.fn(() => new Promise<string>((resolve) => (done = resolve)))
  const search = oneAtATime(task)
  const both = [search(), search()]
  expect(task).toHaveBeenCalledOnce()
  done('one')
  expect(await Promise.all(both)).toEqual(['one', 'one'])
  const next = search()
  expect(task).toHaveBeenCalledTimes(2)
  done('two')
  expect(await next).toBe('two')
})

it('runs again after a task that failed', async () => {
  const task = vi.fn().mockRejectedValueOnce(new Error('no')).mockResolvedValue('yes')
  const search = oneAtATime(task)
  await expect(search()).rejects.toThrow('no')
  expect(await search()).toBe('yes')
})

it.each([
  ['GitHub Copilot CLI 1.0.129.', null],
  ['GitHub Copilot CLI 1.0.49', null],
  ['GitHub Copilot CLI 1.0.48', 'too old'],
  ['GitHub Copilot CLI 0.0.421', 'too old'],
  ['copilot version: v1.34.0', 'not GitHub Copilot CLI'],
  [null, 'did not answer']
])('checks the copilot command version %s', (version, problem) => {
  if (problem === null) expect(copilotVersionProblem(version)).toBeNull()
  else expect(copilotVersionProblem(version)).toContain(problem)
})
