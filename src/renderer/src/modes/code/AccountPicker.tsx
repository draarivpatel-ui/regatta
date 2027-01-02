// Account picker in the pane header for Claude Code and Codex panes.

import { useState } from 'react'
import { ChevronDown, Check, UserRound } from 'lucide-react'
import type { SessionInfo } from '@shared/types'
import { useAccounts } from '../../store/accounts'
import { bridge } from '../../lib/bridge'
import { Popover, MenuItem, cx } from '../../components/ui'

interface AccountPickerProps {
  session: SessionInfo
  /** Container-query classes for the width where the whole account name has room. */
  nameVisibleClass?: string
  iconHiddenClass?: string
  /** As a line of the menu of a pane that has no room for the button. */
  inMenu?: boolean
}

export function AccountPicker({ session, nameVisibleClass = '@[22rem]:inline', iconHiddenClass = '@[22rem]:hidden', inMenu }: AccountPickerProps): React.JSX.Element | null {
  if (session.agent !== 'claude' && session.agent !== 'codex') return null

  const { accounts } = useAccounts()
  const [confirming, setConfirming] = useState<string | null>(null)

  const cliAccounts = accounts.filter((a) => a.cli === session.agent)
  const currentAccount = cliAccounts.find((a) => a.id === session.account) ?? cliAccounts.find((a) => a.isDefault)
  // A restart would lose what the agent does or asks, and what the user has written for it.
  const asksFirst = ['working', 'quiet', 'waiting'].includes(session.status.state) || session.draft === true

  const handlePick = (accountId: string, close: () => void): void => {
    if (asksFirst && accountId !== session.account) {
      setConfirming(accountId)
      return
    }
    void switchAccount(accountId)
    close()
  }

  const handleConfirm = async (): Promise<void> => {
    if (confirming) {
      await switchAccount(confirming)
      setConfirming(null)
    }
  }

  const switchAccount = async (accountId: string): Promise<void> => {
    try {
      await bridge.invoke('session:setAccount', session.id, accountId)
    } catch (err) {
      console.error('Failed to switch account:', err)
    }
  }

  return (
    <Popover
      align="end"
      width={200}
      className="min-w-0"
      button={({ toggle, open }: { toggle: () => void; open: boolean }) => inMenu ? (
        <MenuItem icon={<UserRound size={14} />} label="Switch sign-in" onClick={toggle} testId="pane-actions-account" />
      ) : (
        <button
          type="button"
          onClick={toggle}
          data-testid="pane-account"
          className={cx(
            'inline-flex min-w-0 max-w-full shrink items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium @max-[32rem]:gap-1 @max-[32rem]:px-1',
            'bg-panel/60 border border-line hover:bg-hover transition-colors duration-150',
            confirming && 'opacity-50',
            open && 'bg-hover'
          )}
          title={`Switch account (${currentAccount?.name ?? 'Account'})`}
        >
          <UserRound size={12} className={cx('shrink-0', iconHiddenClass)} />
          <span className={cx('hidden min-w-0 max-w-[120px] truncate', nameVisibleClass)}>{currentAccount?.name ?? 'Account'}</span>
          <ChevronDown size={11} className={cx('shrink-0', open && 'rotate-180')} />
        </button>
      )}
    >
      {(close: () => void) => (
        <div>
          {cliAccounts.map((acc) => (
            <MenuItem
              key={acc.id}
              label={<span className="truncate">{acc.name}</span>}
              hint={acc.isDefault ? 'Default' : acc.id === session.account && !acc.isDefault ? 'current' : undefined}
              icon={acc.isDefault ? <Check size={12} className="text-accent" /> : undefined}
              onClick={() => handlePick(acc.id, close)}
              disabled={confirming !== null && confirming !== acc.id}
            />
          ))}
          {confirming && (
            <div className="border-t border-line p-2">
              <p className="text-[12px] text-muted mb-2">
                Restart this pane with {cliAccounts.find((a) => a.id === confirming)?.name}?
              </p>
              <div className="flex gap-1.5 justify-end">
                <button
                  type="button"
                  onClick={() => { setConfirming(null); close(); }}
                  className="rounded-md px-2 py-1 text-[12px] text-muted hover:text-fg hover:bg-hover"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => { handleConfirm(); close(); }}
                  className="rounded-md px-2 py-1 text-[12px] font-medium text-accent-ink bg-accent hover:bg-accent-bright"
                >
                  Restart
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </Popover>
  )
}