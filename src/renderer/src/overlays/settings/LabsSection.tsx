// Settings > Labs: the early features, each off until switched on. Video, Board and Dictate anywhere
// all work.

import type { Prefs } from '@shared/types'
import { SectionTitle, type SectionProps } from './common'
import { LabsSwitch } from './labs/LabsSwitch'

type LabsKey = keyof Prefs['labs']

export function LabsSection({ prefs, onPatch }: SectionProps): React.JSX.Element {
  const setLabs = (key: LabsKey, value: boolean): void => {
    if (prefs) onPatch({ labs: { ...prefs.labs, [key]: value } })
  }

  return (
    <div className="max-w-[560px]">
      <SectionTitle>Labs</SectionTitle>
      <p className="mt-1 text-[12.5px] leading-relaxed text-muted">Early features. Each one is off until you turn it on.</p>
      {!prefs ? (
        <p className="mt-4 text-[12.5px] text-muted" data-testid="labs-loading">
          Loading
        </p>
      ) : (
        <div className="mt-4 space-y-5">
          <LabsSwitch
            testId="labs-video"
            title="Video"
            description="An agent writes a short video in code; render it to MP4."
            checked={prefs.labs.video}
            onChange={(next) => setLabs('video', next)}
          />
          <LabsSwitch
            testId="labs-board"
            title="Board"
            description="A board whose cards follow your runs."
            checked={prefs.labs.board}
            onChange={(next) => setLabs('board', next)}
          />
          <LabsSwitch
            testId="labs-anywhere"
            title="Dictate anywhere"
            description="Dictation into the app in front with Option+Shift+Command+Space. Needs Accessibility permission; never types into password fields."
            checked={prefs.labs.anywhere}
            onChange={(next) => setLabs('anywhere', next)}
          />
        </div>
      )}
    </div>
  )
}
