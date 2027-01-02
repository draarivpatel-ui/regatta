import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import '../../src/renderer/src/styles/theme.css'

;(window as any).regatta = {
  invoke: async () => [],
  on: () => () => undefined
}

async function boot(): Promise<void> {
  const [
    { CrewModal },
    { ScheduleEditor },
    { TaskEditor },
    { NewVideoDialog },
    { useSessions },
    { useSkills },
    { THEMES, TOKENS },
    { agentDefinition }
  ] = await Promise.all([
    import('../../src/renderer/src/modes/agents/CrewModal'),
    import('../../src/renderer/src/modes/agents/automate/schedules/ScheduleEditor'),
    import('../../src/renderer/src/modes/agents/automate/tasks/TaskEditor'),
    import('../../src/renderer/src/modes/video/NewVideoDialog'),
    import('../../src/renderer/src/store/sessions'),
    import('../../src/renderer/src/store/skills'),
    import('@shared/themes'),
    import('@shared/agents')
  ])

  const params = new URLSearchParams(window.location.search)
  const dialog = params.get('dialog') ?? 'crew'
  const theme = THEMES.find((item) => item.id === (params.get('theme') === 'light' ? 'daylight' : 'harbor')) ?? THEMES[0]!
  for (const token of TOKENS) document.documentElement.style.setProperty(`--color-${token}`, theme.colors[token])
  document.documentElement.style.colorScheme = theme.kind
  document.body.style.background = theme.colors.bg

  const agents = ['claude', 'codex', 'fake'].map((kind) => ({
    ...agentDefinition(kind as never),
    installed: true,
    path: `/usr/bin/${kind}`,
    version: '1.0'
  }))
  useSessions.setState({ agents })
  useSkills.setState({ skills: [], load: async () => undefined })

  const teammate = {
    id: 'mate-1',
    name: 'Release partner',
    role: 'Implementation and release review',
    instructions: '',
    agent: 'claude' as const,
    memory: '',
    createdAt: 0
  }
  const flow = {
    id: 'flow-1',
    name: 'Release check',
    brief: '',
    trigger: 'manual' as const,
    isolate: true,
    steps: [],
    createdAt: 0,
    updatedAt: 0
  }
  const close = (): void => undefined
  const yes = async (): Promise<boolean> => true

  let view: ReactNode
  if (dialog === 'schedule') {
    view = <ScheduleEditor schedule={null} teammates={[teammate]} flows={[flow]} saving={false} serverError={null} onSave={yes} onClose={close} />
  } else if (dialog === 'task') {
    view = <TaskEditor task={null} agents={agents} teammates={[teammate]} saving={false} serverError={null} onSave={yes} onClose={close} />
  } else if (dialog === 'video') {
    view = <NewVideoDialog agents={agents} onClose={close} />
  } else {
    view = <CrewModal onClose={close} onSave={async () => undefined} />
  }

  createRoot(document.getElementById('root')!).render(view)
}

void boot()
