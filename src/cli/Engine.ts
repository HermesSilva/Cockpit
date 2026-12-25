// Which engine backs a tab: the official Claude Code CLI, another vendor's agent CLI (OpenAI's
// Codex, Google's Antigravity, GitHub Copilot), or the Tootega agent (a local model, no account
// and no cost).
//
// All reach the UI through the SAME process contract — stream-json over stdin/stdout, the shapes
// in shared/events.ts. Claude and Tootega speak it natively. The others do not, so their tabs
// spawn a bundled bridge that drives the agent's own protocol and translates: `codex-bridge.js`
// for `codex app-server` (shared/codex/), `acp-bridge.js` for the agents that speak the Agent
// Client Protocol (shared/acp/). Those are the BRIDGED engines, and the hosts treat them alike:
// what differs between them is in `SPECS` below, never in a branch elsewhere.
//
// The engine is chosen ONLY in the panel's Agent combo, per tab: a setting next to it would be a
// second place to choose, and the two would disagree. The last pick is remembered for the next
// new tab, and the Hub (header, sign-in, panels) is about the ACTIVE tab's engine.
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

export type BridgedEngine = 'codex' | 'antigravity' | 'copilot';
export type EngineId = 'claude' | BridgedEngine | 'tootega';

export const BRIDGED: readonly BridgedEngine[] = ['codex', 'antigravity', 'copilot'];

/** An agent that does not speak stream-json: a bundled bridge translates it. */
export function isBridged(engine: string | undefined): engine is BridgedEngine {
  return BRIDGED.includes(engine as BridgedEngine);
}

export interface EngineCaps {
  /** An account to sign in to, with usage limits. */
  account: boolean;
}

const CAPS: Record<EngineId, EngineCaps> = {
  claude: { account: true },
  codex: { account: true },
  antigravity: { account: true },
  copilot: { account: true },
  tootega: { account: false },
};

export interface BridgedSpec {
  /** The agent in a sentence ("Codex finished responding"). */
  name: string;
  /** Its CLI, as the Hub names it. */
  label: string;
  /** Executable when the setting is empty. */
  exe: string;
  /** Settings (under `tootega.`) with its path, default model and default effort. */
  pathKey: string;
  modelKey: string;
  effortKey: string;
  /** The bundled bridge that is spawned, in `dist/`. */
  bridge: string;
  /** npm package whose latest version is the CLI's, when it is published there. */
  pkg?: string;
  /** Typed in a terminal to install the CLI, and to update it. */
  install: string;
  update: string;
  /** Arguments that sign in and out (after the executable). Empty = the CLI has no such command. */
  login: string;
  logout: string;
  /** Effort levels until the catalogue answers (then each model brings its own list). */
  efforts: string[];
}

const NPM = (pkg: string) => `npm install -g ${pkg}@latest`;
const AGY_INSTALL =
  process.platform === 'win32'
    ? 'powershell -NoProfile -Command "irm https://antigravity.google/cli/install.ps1 | iex"'
    : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';

export const SPECS: Record<BridgedEngine, BridgedSpec> = {
  codex: {
    name: 'Codex',
    label: 'Codex CLI',
    exe: 'codex',
    pathKey: 'codexPath',
    modelKey: 'codexModel',
    effortKey: 'codexEffort',
    bridge: 'codex-bridge.js',
    pkg: '@openai/codex',
    install: NPM('@openai/codex'),
    update: NPM('@openai/codex'),
    login: 'login',
    logout: 'logout',
    efforts: ['low', 'medium', 'high', 'xhigh'],
  },
  antigravity: {
    name: 'Antigravity',
    label: 'Antigravity CLI',
    exe: 'agy',
    pathKey: 'antigravityPath',
    modelKey: 'antigravityModel',
    effortKey: 'antigravityEffort',
    bridge: 'acp-bridge.js',
    install: AGY_INSTALL,
    update: 'agy update',
    login: 'login',
    logout: 'logout',
    efforts: ['low', 'medium', 'high', 'xhigh'],
  },
  copilot: {
    name: 'Copilot',
    label: 'GitHub Copilot CLI',
    exe: 'copilot',
    pathKey: 'copilotPath',
    modelKey: 'copilotModel',
    effortKey: 'copilotEffort',
    bridge: 'acp-bridge.js',
    pkg: '@github/copilot',
    install: NPM('@github/copilot'),
    update: NPM('@github/copilot'),
    login: 'login',
    // The CLI signs out from inside a session (`/logout`), not from a subcommand.
    logout: '',
    efforts: ['low', 'medium', 'high', 'xhigh'],
  },
};

export function cfg(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('tootega');
}

/**
 * Master switch for the local engine (`tootega.tootegaEnabled`, off by default). Off means
 * Tootega does not exist for this installation: nothing spawns `agent.exe` and the picker does
 * not offer it. It is the single place to answer "is the local engine in play?".
 */
export function tootegaEnabled(): boolean {
  return cfg().get<boolean>('tootegaEnabled', false);
}

/** Engines this installation offers. */
export function availableEngines(): EngineId[] {
  return tootegaEnabled() ? ['claude', ...BRIDGED, 'tootega'] : ['claude', ...BRIDGED];
}

/** Narrows anything (a stored value, a webview message) to an engine on offer. Else Claude. */
export function toEngineId(v: unknown): EngineId {
  return availableEngines().find((e) => e === v) ?? 'claude';
}

const LAST_ENGINE_KEY = 'lastEngine';
let memory: vscode.Memento | undefined;
let activeTabEngine: (() => EngineId | undefined) | undefined;

/** Wires, at activation, where the last pick is kept and how to read the active tab's engine. */
export function bindEngineState(m: vscode.Memento, active: () => EngineId | undefined): void {
  memory = m;
  activeTabEngine = active;
}

/** The engine a new tab starts on: the last one picked in the panel. */
export function defaultEngine(): EngineId {
  return toEngineId(memory?.get<string>(LAST_ENGINE_KEY));
}

export function rememberEngine(e: EngineId): void {
  void memory?.update(LAST_ENGINE_KEY, e);
}

/** The engine the Hub is about: the active tab's, or the next tab's when there is none yet. */
export function currentEngine(): EngineId {
  return activeTabEngine?.() ?? defaultEngine();
}

export function engineCaps(engine: EngineId): EngineCaps {
  return CAPS[engine];
}

export function engineLabel(engine: EngineId): string {
  return isBridged(engine) ? SPECS[engine].label : engine === 'tootega' ? 'Tootega Code CLI' : 'Claude Code CLI';
}

/** The agent in a sentence. */
export function engineName(engine: EngineId | undefined): string {
  return isBridged(engine) ? SPECS[engine].name : engine === 'tootega' ? 'Tootega' : 'Claude';
}

/** Configured path of the engine's executable (for a bridged one: its CLI, not the bridge). */
export function enginePath(engine: EngineId): string {
  if (isBridged(engine)) {
    const spec = SPECS[engine];
    return cfg().get<string>(spec.pathKey, spec.exe).trim() || spec.exe;
  }
  if (engine === 'tootega') return cfg().get<string>('tootegaPath', 'agent.exe');
  return cfg().get<string>('claudePath', 'claude');
}

/** `host:port` of the tootega engine server. Empty means the agent's default. */
export function tootegaServer(): string {
  return cfg().get<string>('tootegaServer', '127.0.0.1:8080').trim();
}

/**
 * Where a bridge writes its agent's conversations of a folder, in the Claude transcript shape.
 * Outside `~/.claude/projects` on purpose: listed there, another agent's id would be offered to
 * `claude --resume`, which does not know it.
 */
export function bridgedTranscriptDir(engine: BridgedEngine, encodedCwd: string): string {
  return path.join(os.homedir(), '.claude', 'tootega', `${engine}-sessions`, encodedCwd);
}

/** The arguments that tell a bridge which CLI to drive (the two bridges name it differently). */
export function bridgeTarget(engine: BridgedEngine, cliPath: string): string[] {
  return engine === 'codex' ? ['--codex', cliPath] : ['--agent', engine, '--cli', cliPath];
}
