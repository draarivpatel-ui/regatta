import { expect, it } from 'vitest'
import { AGENTS, canRunHeadless } from './agents'
import { THEMES, contrast, hexToRgb, rgbToHex } from './themes'

it('has a one-line install command for every agent a person can install, and only for those', () => {
  for (const agent of Object.values(AGENTS)) {
    if (agent.kind === 'shell' || agent.kind === 'fake') expect(agent.install, agent.name).toBeUndefined()
    else expect(agent.install, agent.name).toMatch(/^(?:curl -\w+ https:\/\/\S+ \| (?:ba)?sh|npm install -g \S+)$/)
  }
})

it('has a badge for every agent that can be read in each theme', () => {
  // The two letters stand on 16 percent of their own color over what is behind the badge (components/marks.tsx).
  const tint = (color: string, behind: string): string => {
    const [a, b] = [hexToRgb(color)!, hexToRgb(behind)!]
    return rgbToHex(...(a.map((c, i) => c * 0.16 + b[i]! * 0.84) as [number, number, number]))
  }
  for (const theme of THEMES) {
    for (const agent of Object.values(AGENTS)) {
      const color = (theme.kind === 'light' && agent.lightColor) || agent.color
      for (const behind of ['bg', 'chrome', 'panel', 'raised'] as const) {
        expect(contrast(color, tint(color, theme.colors[behind])), `${agent.name} in ${theme.name} on ${behind}`).toBeGreaterThanOrEqual(4.5)
      }
    }
  }
})

it('defines GitHub Copilot as a built-in agent with its own mark and official npm install line', () => {
  expect(AGENTS.copilot).toMatchObject({
    kind: 'copilot',
    name: 'GitHub Copilot',
    short: 'copilot',
    command: 'copilot',
    monogram: 'Co',
    signals: 'hooks',
    install: 'npm install -g @github/copilot'
  })
  expect(AGENTS.copilot.color).toMatch(/^#[0-9a-f]{6}$/i)
  expect(AGENTS.copilot.lightColor).toMatch(/^#[0-9a-f]{6}$/i)
})

it('offers only agents with a headless runner for tasks', () => {
  for (const kind of ['claude', 'codex', 'gemini', 'grok', 'opencode', 'fake'] as const) expect(canRunHeadless(kind)).toBe(true)
  for (const kind of ['copilot', 'aider', 'cursor', 'qwen', 'amp', 'shell'] as const) expect(canRunHeadless(kind)).toBe(false)
})
