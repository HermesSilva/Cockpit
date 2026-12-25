// One-shot questions to a bridged agent for the panels: models, account, limits, MCP servers.
// Runs the same bridge the tabs do, in `--query` mode, so each agent's protocol lives in one
// place (shared/codex/, shared/acp/). Both bridges answer in the same shapes.
import { spawn, spawnSync } from 'node:child_process';
import type { McpServerInfo, PlanBucket, UsageAccount, UsageBucket, ScopedBucket } from '../../shared/protocol';
import { log } from '../util/logger';
import { bridgeTarget, type BridgedEngine } from './Engine';

export interface BridgeModel {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort?: string;
  isDefault?: boolean;
  /** Usable window. Absent when the agent does not publish it (Codex: until it caches its catalogue). */
  contextTokens?: number;
  maxContextTokens?: number;
}

export interface BridgeUsage extends UsageAccount {
  fiveHour?: UsageBucket;
  sevenDay?: UsageBucket;
  weeklyScoped?: ScopedBucket[];
  planBuckets?: PlanBucket[];
  error?: string;
}

interface Answers {
  models: { models: BridgeModel[] };
  account: UsageAccount;
  usage: BridgeUsage;
  mcp: { servers: McpServerInfo[] };
  delete: { deleted: number };
}

const TIMEOUT_MS = 30_000; // `mcp` starts the servers, `usage` goes to the network

export type BridgeQuestion = keyof Answers;

/** Never throws: undefined when the agent could not answer (missing, too old, timed out). */
export function bridgeQuery<K extends keyof Answers>(
  bridgePath: string,
  engine: BridgedEngine,
  cliPath: string,
  cwd: string,
  what: K,
  extra: string[] = [],
): Promise<Answers[K] | undefined> {
  return new Promise((resolve) => {
    let out = '';
    const proc = spawn(
      process.execPath,
      [bridgePath, ...bridgeTarget(engine, cliPath), '--cwd', cwd, '--query', what, ...extra],
      { cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true },
    );
    const timer = setTimeout(() => {
      log(`${engine} query ${what}: timeout`);
      // The CLI is a grandchild: ending only the bridge would leave it behind on Windows.
      if (process.platform === 'win32' && proc.pid) spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F']);
      else proc.kill();
    }, TIMEOUT_MS);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (c: string) => (out += c));
    proc.stderr.resume();
    proc.on('error', (e) => {
      clearTimeout(timer);
      log(`${engine} query ${what}: ${e.message}`);
      resolve(undefined);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      try {
        const answer = JSON.parse(out) as Answers[K] & { error?: string };
        // `usage` reports its own partial failure; any other error means there is no answer.
        if (code !== 0) log(`${engine} query ${what}: ${answer.error ?? `exit ${code}`}`);
        resolve(code === 0 ? answer : undefined);
      } catch {
        log(`${engine} query ${what}: no answer (exit ${code})`);
        resolve(undefined);
      }
    });
  });
}
