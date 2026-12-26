import { expect, it, vi } from 'vitest'
import type { AccountInfo } from '@shared/types'
import { useAccounts } from './accounts'

const answers: ((list: AccountInfo[]) => void)[] = []
let changed: (list: AccountInfo[]) => void = () => {}
vi.mock('../lib/bridge', () => ({
  bridge: {
    on: (_channel: string, listener: typeof changed) => { changed = listener },
    invoke: () => new Promise((resolve) => { answers.push(resolve) })
  }
}))
const list = (id: string) => [{ id }] as AccountInfo[]

it('never replaces a newer list with an older answer', async () => {
  const { load } = useAccounts.getState()
  const first = load()
  const second = load()
  answers[1]!(list('new'))
  await second
  answers[0]!(list('old'))
  await first
  expect(useAccounts.getState().accounts).toEqual(list('new'))

  const third = load()
  changed(list('changed'))
  answers[2]!(list('old'))
  await third
  expect(useAccounts.getState().accounts).toEqual(list('changed'))
})
