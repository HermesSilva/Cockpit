// What the panel needs to know about each agent that is not Claude Code: how its texts name it
// and where its links go. One table, so no component tests for an agent by name — the same rule
// the hosts follow (src/cli/Engine.ts, Cli/Engines.cs).
//
// These are the BRIDGED agents: the ones whose CLI does not speak the Cockpit's stream-json
// contract and is driven through a bundled bridge (shared/codex/, shared/acp/).

export interface AgentInfo {
  /** The agent in a sentence. */
  agent: string;
  /** Its CLI, as the Hub names it. */
  cli: string;
  /** Whose account signs in to it. */
  account: string;
  /** The executable, as typed in a terminal. */
  exe: string;
  /** Where its usage is managed, as shown in a text. */
  site: string;
  /** The command that updates the CLI. */
  update: string;
  usageUrl: string;
  docsUrl: string;
  releasesUrl: string;
  /** The version its bridge was written and tested against: an older CLI may not speak it. */
  minVersion: string;
  /** Placeholder of the field where a model id is typed. */
  modelHint: string;
  /**
   * What goes before the plan's name in the Usage panel ("plus" -> "ChatGPT Plus"). Empty when the
   * agent already reports the plan by its full name ("Google AI Pro").
   */
  planBrand: string;
}

const AGENTS: Record<string, AgentInfo> = {
  codex: {
    agent: 'Codex',
    cli: 'Codex CLI',
    account: 'ChatGPT',
    exe: 'codex',
    site: 'chatgpt.com',
    update: 'npm install -g @openai/codex@latest',
    usageUrl: 'https://chatgpt.com/codex/settings/usage',
    docsUrl: 'https://developers.openai.com/codex/cli',
    releasesUrl: 'https://github.com/openai/codex/releases',
    minVersion: '0.179.0',
    modelHint: 'gpt-…',
    planBrand: 'ChatGPT',
  },
  antigravity: {
    agent: 'Antigravity',
    cli: 'Antigravity CLI',
    account: 'Google',
    exe: 'agy',
    site: 'antigravity.google',
    update: 'agy update',
    usageUrl: 'https://antigravity.google/docs/plans/',
    docsUrl: 'https://antigravity.google/docs/getting-started/',
    releasesUrl: 'https://github.com/google-antigravity/antigravity-cli',
    minVersion: '1.6.4',
    modelHint: 'gemini-…',
    planBrand: '',
  },
  copilot: {
    agent: 'Copilot',
    cli: 'GitHub Copilot CLI',
    account: 'GitHub',
    exe: 'copilot',
    site: 'github.com',
    update: 'npm install -g @github/copilot@latest',
    usageUrl: 'https://github.com/settings/copilot',
    docsUrl: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli',
    releasesUrl: 'https://github.com/github/copilot-cli/releases',
    minVersion: '1.0.129',
    modelHint: 'gpt-… / claude-…',
    planBrand: 'GitHub Copilot',
  },
};

/** The agent behind an engine id, when it is a bridged one. */
export function agentInfo(engine: string | undefined): AgentInfo | undefined {
  return engine ? AGENTS[engine] : undefined;
}

const TOKEN = /\{(agent|cli|account|exe|site|update)\}/g;

/** Fills the agent's words into a text written once for all of them (`{agent}`, `{cli}`, …). */
export function fillAgent(text: string, info: AgentInfo): string {
  return text.replace(TOKEN, (_, key: 'agent' | 'cli' | 'account' | 'exe' | 'site' | 'update') => info[key]);
}
