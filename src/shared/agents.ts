// Built-in agent definitions. Marks are our own two-letter monograms, not company logos.

import type { AgentDefinition, AgentKind, BuiltInAgentKind, CustomAgentConfig, CustomAgentKind } from './types'

export const AGENTS: Record<BuiltInAgentKind, AgentDefinition> = {
  claude: {
    kind: 'claude',
    name: 'Claude Code',
    short: 'claude',
    command: 'claude',
    args: [],
    monogram: 'Cl',
    color: '#d9825b',
    lightColor: '#943a1c',
    signals: 'hooks',
    // https://code.claude.com/docs/en/setup
    install: 'curl -fsSL https://claude.ai/install.sh | bash'
  },
  codex: {
    kind: 'codex',
    name: 'Codex',
    short: 'codex',
    command: 'codex',
    args: [],
    monogram: 'Cx',
    color: '#e5e7eb',
    lightColor: '#4e5565',
    signals: 'notify',
    // https://github.com/openai/codex
    install: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh'
  },
  copilot: {
    kind: 'copilot',
    name: 'GitHub Copilot',
    short: 'copilot',
    command: 'copilot',
    args: [],
    monogram: 'Co',
    color: '#38bdf8',
    lightColor: '#075985',
    signals: 'hooks',
    // https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli
    install: 'npm install -g @github/copilot'
  },
  gemini: {
    kind: 'gemini',
    name: 'Gemini CLI',
    short: 'gemini',
    command: 'gemini',
    args: [],
    monogram: 'Ge',
    color: '#8b9cf7',
    lightColor: '#3346c0',
    signals: 'output',
    // https://github.com/google-gemini/gemini-cli
    install: 'npm install -g @google/gemini-cli'
  },
  grok: {
    kind: 'grok',
    name: 'Grok',
    short: 'grok',
    command: 'grok',
    args: [],
    monogram: 'Gk',
    color: '#cbd5e1',
    lightColor: '#3c5a80',
    signals: 'output',
    // https://docs.grok.com/build/overview
    install: 'curl -fsSL https://x.ai/cli/unified/install.sh | bash'
  },
  cursor: {
    kind: 'cursor',
    name: 'Cursor Agent',
    short: 'cursor',
    command: 'cursor-agent',
    args: [],
    monogram: 'Cu',
    color: '#a3a3a3',
    lightColor: '#565656',
    signals: 'output',
    // https://cursor.com/cli (the same installer as Grok, it adds both commands)
    install: 'curl -fsSL https://x.ai/cli/unified/install.sh | bash'
  },
  aider: {
    kind: 'aider',
    name: 'Aider',
    short: 'aider',
    command: 'aider',
    args: [],
    monogram: 'Ai',
    color: '#4ade80',
    lightColor: '#12612f',
    signals: 'output',
    // https://aider.chat/docs/install.html
    install: 'curl -LsSf https://aider.chat/install.sh | sh'
  },
  opencode: {
    kind: 'opencode',
    name: 'OpenCode',
    short: 'opencode',
    command: 'opencode',
    args: [],
    monogram: 'Oc',
    color: '#f0abfc',
    lightColor: '#8b12a0',
    signals: 'output',
    // https://opencode.ai/docs
    install: 'curl -fsSL https://opencode.ai/v2/install | bash'
  },
  qwen: {
    kind: 'qwen',
    name: 'Qwen Code',
    short: 'qwen',
    command: 'qwen',
    args: [],
    monogram: 'Qw',
    color: '#a78bfa',
    lightColor: '#5b34c4',
    signals: 'output',
    // https://github.com/QwenLM/qwen-code
    install: 'npm install -g @qwen-code/qwen-code@latest'
  },
  amp: {
    kind: 'amp',
    name: 'Amp',
    short: 'amp',
    command: 'amp',
    args: [],
    monogram: 'Am',
    color: '#fb923c',
    lightColor: '#7a4a06',
    signals: 'output',
    // https://ampcode.com/docs/cli
    install: 'curl -fsSL https://ampcode.com/install.sh | bash'
  },
  shell: {
    kind: 'shell',
    name: 'Terminal',
    short: 'shell',
    command: '',
    args: [],
    monogram: '>_',
    color: '#94a3b8',
    lightColor: '#47566c',
    signals: 'output'
  },
  fake: {
    kind: 'fake',
    name: 'Test Agent',
    short: 'test-agent',
    command: 'node',
    args: [],
    monogram: 'Ta',
    color: '#2dd4bf',
    lightColor: '#135f55',
    signals: 'output',
    internal: true
  }
}

/** Is this the identity of an agent somebody added in Settings? */
export function isCustomAgentKind(kind: string): kind is CustomAgentKind {
  return /^custom:[a-z0-9][a-z0-9-]{0,39}$/.test(kind)
}

const customDefinitions = new Map<string, AgentDefinition>()

/** Is this one of the agents Regatta itself knows? Custom agents are pane agents only. */
export function isBuiltInAgentKind(kind: string): kind is BuiltInAgentKind {
  return Object.prototype.hasOwnProperty.call(AGENTS, kind)
}

/**
 * Makes the definitions of custom agents available to renderer displays.
 * They stay out of AGENTS itself: lists of agents Regatta knows how to run headless contain built-ins only.
 */
export function registerAgentDefinitions(definitions: AgentDefinition[]): void {
  for (const definition of definitions) {
    if (isCustomAgentKind(definition.kind)) customDefinitions.set(definition.kind, { ...definition, args: [...definition.args] })
  }
}

function fallbackDefinition(kind: AgentKind): AgentDefinition {
  const custom = isCustomAgentKind(kind)
  return {
    kind,
    name: custom ? 'Custom agent' : kind,
    short: custom ? 'custom' : kind,
    command: '',
    args: [],
    monogram: custom ? 'Ca' : 'Ag',
    color: '#67e8f9',
    lightColor: '#155e75',
    signals: 'output'
  }
}

/** The display definition of a built-in or registered custom agent. Unknown kinds get a harmless text-only fallback. */
export function agentDefinition(kind: AgentKind): AgentDefinition {
  if (isBuiltInAgentKind(kind)) return AGENTS[kind]
  return customDefinitions.get(kind) ?? fallbackDefinition(kind)
}

/** Turns a custom agent's stored data into the same shape built-in agents have. */
export function customAgentDefinition(config: CustomAgentConfig): AgentDefinition {
  const words = config.name.trim().split(/\s+/).filter(Boolean)
  const initials = words.map((word) => Array.from(word)[0]).filter((letter): letter is string => Boolean(letter))
  const monogram = (initials.length > 1 ? initials.slice(0, 2).join('') : Array.from(config.name.trim()).slice(0, 2).join('')).toUpperCase() || 'C'
  const short = config.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'custom'
  return {
    kind: config.id,
    name: config.name,
    short,
    command: config.command,
    args: [...config.args],
    monogram,
    color: '#67e8f9',
    lightColor: '#155e75',
    signals: 'output'
  }
}

const TASK_AGENT_KINDS = new Set<BuiltInAgentKind>(['claude', 'codex', 'gemini', 'grok', 'opencode', 'fake'])

/**
 * Whether Regatta can run this agent without a pane and measure the tokens of that run.
 * Tasks, heats, flows, night watch and budgets all use this one answer.
 */
export function canRunTasks(kind: AgentKind): boolean {
  return isBuiltInAgentKind(kind) && TASK_AGENT_KINDS.has(kind)
}

export const AGENT_ORDER: AgentKind[] = [
  'claude',
  'codex',
  'copilot',
  'gemini',
  'grok',
  'cursor',
  'opencode',
  'qwen',
  'amp',
  'aider',
  'shell'
]

export function agentOrder(kind: AgentKind): number {
  const index = AGENT_ORDER.indexOf(kind)
  return index === -1 ? AGENT_ORDER.length : index
}
