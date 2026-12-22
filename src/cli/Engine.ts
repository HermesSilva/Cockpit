// Which engine backs a tab: the official Claude Code CLI, OpenAI's Codex CLI, or the Tootega
// agent (a local model, no account and no cost).
//
// All reach the UI through the SAME process contract — stream-json over stdin/stdout, the shapes
// in shared/events.ts. Claude and Tootega speak it natively; Codex speaks JSON-RPC, so its tabs
// spawn `dist/codex-bridge.js`, which drives `codex app-server` and translates (shared/codex/).
//
// The engine is chosen ONLY in the panel's Agent combo, per tab: a setting next to it would be a
// second place to choose, and the two would disagree. The last pick is remembered for the next
// new tab, and the Hub (header, sign-in, panels) is about the ACTIVE tab's engine.
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

export type EngineId = 'claude' | 'codex' | 'tootega';

export interface EngineCaps {
  /** An account to sign in to, with usage limits. */
  account: boolean;
}

const CAPS: Record<EngineId, EngineCaps> = {
  claude: { account: true },
  codex: { account: true },
  tootega: { account: false },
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
  return tootegaEnabled() ? ['claude', 'codex', 'tootega'] : ['claude', 'codex'];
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
  return engine === 'codex' ? 'Codex CLI' : engine === 'tootega' ? 'Tootega Code CLI' : 'Claude Code CLI';
}

/** Configured path of the engine's executable (for Codex: the `codex` CLI, not the bridge). */
export function enginePath(engine: EngineId): string {
  if (engine === 'codex') return cfg().get<string>('codexPath', 'codex').trim() || 'codex';
  if (engine === 'tootega') return cfg().get<string>('tootegaPath', 'agent.exe');
  return cfg().get<string>('claudePath', 'claude');
}

/** `host:port` of the tootega engine server. Empty means the agent's default. */
export function tootegaServer(): string {
  return cfg().get<string>('tootegaServer', '127.0.0.1:8080').trim();
}

/**
 * Where the bridge writes the Codex conversations of a folder, in the Claude transcript shape.
 * Outside `~/.claude/projects` on purpose: listed there, a Codex id would be offered to
 * `claude --resume`, which does not know it.
 */
export function codexTranscriptDir(encodedCwd: string): string {
  return path.join(os.homedir(), '.claude', 'tootega', 'codex-sessions', encodedCwd);
}
