// One-shot questions to Codex for the panels: models, account, limits, MCP servers. Runs the same
// bridge the tabs do, in `--query` mode, so the JSON-RPC lives in one place (shared/codex/).
import { spawn, spawnSync } from 'node:child_process';
import type { McpServerInfo, UsageAccount, UsageBucket, ScopedBucket } from '../../shared/protocol';
import { log } from '../util/logger';

export interface CodexModel {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort?: string;
  isDefault?: boolean;
  /** Usable window. Absent until Codex caches its catalogue (first signed-in run). */
  contextTokens?: number;
  maxContextTokens?: number;
}

export interface CodexUsage extends UsageAccount {
  fiveHour?: UsageBucket;
  sevenDay?: UsageBucket;
  weeklyScoped?: ScopedBucket[];
  error?: string;
}

interface Answers {
  models: { models: CodexModel[] };
  account: UsageAccount;
  usage: CodexUsage;
  mcp: { servers: McpServerInfo[] };
  delete: { deleted: number };
}

const TIMEOUT_MS = 30_000; // `mcp` starts the servers, `usage` goes to the network

/** Never throws: undefined when Codex could not answer (missing, too old, timed out). */
export function codexQuery<K extends keyof Answers>(
  bridgePath: string,
  codexPath: string,
  cwd: string,
  what: K,
  extra: string[] = [],
): Promise<Answers[K] | undefined> {
  return new Promise((resolve) => {
    let out = '';
    const proc = spawn(
      process.execPath,
      [bridgePath, '--codex', codexPath, '--cwd', cwd, '--query', what, ...extra],
      { cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true },
    );
    const timer = setTimeout(() => {
      log(`codex query ${what}: timeout`);
      // The CLI is a grandchild: ending only the bridge would leave it behind on Windows.
      if (process.platform === 'win32' && proc.pid) spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F']);
      else proc.kill();
    }, TIMEOUT_MS);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (c: string) => (out += c));
    proc.stderr.resume();
    proc.on('error', (e) => {
      clearTimeout(timer);
      log(`codex query ${what}: ${e.message}`);
      resolve(undefined);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      try {
        const answer = JSON.parse(out) as Answers[K] & { error?: string };
        // `usage` reports its own partial failure; any other error means there is no answer.
        if (code !== 0) log(`codex query ${what}: ${answer.error ?? `exit ${code}`}`);
        resolve(code === 0 ? answer : undefined);
      } catch {
        log(`codex query ${what}: no answer (exit ${code})`);
        resolve(undefined);
      }
    });
  });
}
