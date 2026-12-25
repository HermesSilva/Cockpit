// End-to-end check against the REAL agents (spawns `agy` and `copilot`, spends quota).
// Outside the normal suite: it only runs with COCKPIT_E2E=1, after `npm run build`.
//   COCKPIT_E2E=1 npx vitest run test/AcpLive.test.ts
//
// It runs the host's own Session on top of the bundled ACP bridge, exactly as a tab does, and
// proves for each agent that is installed and signed in:
//   1. a turn with a tool reaches the panel as text, a tool card and its result, with an
//      approval in between;
//   2. the conversation lands in the bridge's transcript folder and can be listed;
//   3. a second process resumes it, and the agent still knows what was said.
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CliProcessManager } from '../src/cli/CliProcessManager';
import { Session, type SessionHooks } from '../src/session/Session';
import { listSessions } from '../src/session/SessionStore';
import type { BridgedEngine } from '../src/cli/Engine';

const LIVE = process.env.COCKPIT_E2E === '1';
const BRIDGE = path.resolve(__dirname, '..', 'dist', 'acp-bridge.js');
// vitest swallows the console of a passing test; the evidence goes to a file.
const LOG = path.join(os.tmpdir(), 'acp-e2e-report.txt');

function report(line: string): void {
  console.log(line);
  fs.appendFileSync(LOG, line + '\n', 'utf8');
}

interface Run {
  session: Session;
  out: any[];
  /** Resolves when the turn in flight ends. */
  turn: (text: string) => Promise<void>;
}

function open(engine: BridgedEngine, cli: string, cwd: string, transcriptDir: string, resume?: string): Run {
  const out: any[] = [];
  let done: (() => void) | undefined;
  const hooks: SessionHooks = {
    emit: (m: any) => {
      out.push(m);
      // The panel answers these; here every approval is allowed and every question takes the
      // second option.
      if (m.kind === 'permissionRequest') session.decide(m.requestId, 'allow');
      if (m.kind === 'askRequest') session.answer(m.requestId, { [m.questions[0].question]: m.questions[0].options[1]?.label ?? 'yes' });
    },
    onBusy: () => undefined,
    onResult: () => done?.(),
    onInteraction: () => undefined,
    onInit: () => undefined,
    onAuthRequired: () => undefined,
    fileText: () => undefined,
    claudePath: () => cli,
    cwd: () => cwd,
    engine: () => engine,
    bridge: () => ({ bridgePath: BRIDGE, transcriptDir }),
    settings: () => ({ model: 'default', effort: 'default', permission: 'default', allowAgents: false, enableTodoTools: false }),
    askLanguage: () => 'en',
    extraSystemPrompt: () => undefined,
    quietPrompt: () => undefined,
  } as unknown as SessionHooks;
  const session = new Session(hooks);
  if (resume) session.resume(resume);
  return {
    session,
    out,
    turn: (text) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${engine}: the turn did not end in time`)), 150_000);
        done = () => {
          clearTimeout(timer);
          done = undefined;
          resolve();
        };
        session.send(text);
      }),
  };
}

const said = (out: any[]) => out.filter((m) => m.kind === 'assistantText').map((m) => m.delta).join('');

const AGENTS: { engine: BridgedEngine; configured: string }[] = [
  { engine: 'antigravity', configured: 'agy' },
  { engine: 'copilot', configured: 'copilot' },
];

describe.skipIf(!LIVE)('ACP agents against the real CLIs', () => {
  for (const { engine, configured } of AGENTS) {
    it(`${engine}: a turn with a tool, its transcript, and a resume`, async () => {
      const found = CliProcessManager.resolve(configured, engine);
      if (!found.ok) {
        report(`${engine}: CLI not found, skipped (${found.error})`);
        return;
      }
      expect(fs.existsSync(BRIDGE), 'run `npm run build` first').toBe(true);
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `cockpit-acp-${engine}-`));
      const cwd = path.join(root, 'work');
      const transcripts = path.join(root, 'transcripts');
      fs.mkdirSync(cwd);
      report(`\n=== ${engine} (${found.version?.split('\n')[0]}) @ ${found.path}`);

      // --- 1. a turn with a tool ---
      const a = open(engine, found.path, cwd, transcripts);
      await a.turn('Create a file named note.txt containing the single line ZEBRA-42, then run the shell command "echo done". Answer in one short sentence.');
      const init = a.out.find((m) => m.kind === 'sessionInit');
      const tools = a.out.filter((m) => m.kind === 'toolUse').map((m) => m.name);
      const results = a.out.filter((m) => m.kind === 'toolResult');
      const asked = a.out.filter((m) => m.kind === 'permissionRequest').map((m) => m.tool);
      const stats = a.session.stats.snapshot();
      report(`session ${init?.sessionId} model=${init?.model} commands=${init?.slashCommands?.length}`);
      report(`tools: ${tools.join(', ')} | approvals asked: ${asked.join(', ') || 'none'} | results: ${results.length}`);
      report(`answer: ${said(a.out).trim().slice(0, 160)}`);
      report(`context ${stats.contextUsed}/${stats.contextLimit} | cost $${stats.sessionCostUsd}`);
      expect(init?.sessionId).toBeTruthy();
      expect(tools.length).toBeGreaterThan(0);
      expect(results.length).toBe(tools.length);
      expect(said(a.out).trim()).not.toBe('');
      expect(fs.readFileSync(path.join(cwd, 'note.txt'), 'utf8')).toContain('ZEBRA-42');
      expect(stats.contextUsed).toBeGreaterThan(0);
      expect(stats.contextLimit).toBeGreaterThan(100_000);
      expect(stats.sessionCostUsd).toBe(0);
      a.session.stop();

      // --- 2. the transcript ---
      const listed = listSessions(cwd, 10, transcripts);
      report(`transcript: ${listed.map((s) => `${s.id} (${s.messageCount} messages)`).join(', ')}`);
      expect(listed.map((s) => s.id)).toEqual([init.sessionId]);

      // --- 3. resume in a new process ---
      const b = open(engine, found.path, cwd, transcripts, init.sessionId);
      await b.turn('Which exact text did you write into note.txt in this conversation? Answer with just that text, without reading the file again.');
      const again = b.out.find((m) => m.kind === 'sessionInit');
      report(`resumed ${again?.sessionId}: ${said(b.out).trim().slice(0, 120)}`);
      expect(again?.sessionId).toBe(init.sessionId);
      expect(said(b.out)).toContain('ZEBRA-42');
      b.session.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }, 400_000);
  }
});
