// acp-bridge: a process that speaks the Claude Code stream-json contract on its own stdin/stdout
// and drives an ACP agent (JSON-RPC 2.0 over stdio) behind it: the Antigravity CLI (`agy acp`)
// or the GitHub Copilot CLI (`copilot --acp`).
//
// Both Cockpits spawn this instead of `claude` when a tab runs on one of those agents — the VS
// Code host with its own Node (`process.execPath` + ELECTRON_RUN_AS_NODE), the Visual Studio host
// with the `node` on PATH. One Node script on purpose: the translation exists once, not once in
// TypeScript and again in C#. It is the sibling of shared/codex/bridge.ts and takes the same
// arguments, so the hosts treat the three bridged agents alike.
//
//   node acp-bridge.js --agent antigravity|copilot --cli <path> --cwd <dir> [--model <id>]
//        [--effort <level>] [--mode <claude permission mode>] [--resume <session id>]
//        [--transcript-dir <dir>] [--instructions-file <file>]
//   node acp-bridge.js --agent <id> --cli <path> --cwd <dir> --query models|account|usage|mcp|delete
//        [--ids <a,b>]   one JSON line on stdout, then exit: what the hosts' panels need.
//        (Copilot's quota is asked of `copilot --headless`, its SDK's server: ACP has no word for it.)
//
// Input (stdin, one JSON per line, the Claude shapes):
//   {type:'user', message:{content:[text|image blocks]}}      → session/prompt
//   {type:'control_request', request:{subtype:'interrupt'}}    → session/cancel
//   {type:'control_response', response:{request_id, response}} → answers an approval or question
// Output (stdout): the events of shared/events.ts, produced by `AcpTranslator`.
//
// Each conversation is also written to `<transcript-dir>/<session id>.jsonl`, in the Claude
// transcript shape, so the hosts list and repaint it with the parser they already have. The
// agent keeps its own copy (what `session/load` resumes).
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  AcpTranslator,
  acpPolicyFor,
  agentOf,
  asObj,
  contentOfAnswers,
  copilotPlan,
  editStaysIn,
  EFFORTS,
  fieldsOfSchema,
  modelsOfList,
  modelsOfOption,
  permissionOutcome,
  planBuckets,
  planOfCall,
  rateLimitEvents,
  readableError,
  str,
  type AcpPermissionOption,
  type AcpPolicy,
  type AcpPromptResponse,
  type AcpToolCall,
  type AgentProfile,
  type Question,
  type QuotaBucket,
  type ToolView,
} from './translator';

type Obj = Record<string, unknown>;

/** Line the hosts leave in a transcript they cut (rewind), and ours once it was told. */
const REWIND = 'codex_rewind';
const REWIND_DONE = 'codex_rewind_done';
/** What the hosts send as the reason of a denial with no feedback typed. */
const PLAIN_DENIAL = 'Denied by user';

interface Args {
  agent: AgentProfile;
  cli: string;
  cwd: string;
  model?: string;
  effort?: string;
  mode?: string;
  resume?: string;
  transcriptDir?: string;
  instructionsFile?: string;
  query?: string;
  ids: string[];
}

function parseArgs(argv: string[]): Args {
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
  };
  const agent = agentOf(get('--agent'));
  return {
    agent,
    cli: get('--cli') || (agent.id === 'copilot' ? 'copilot' : 'agy'),
    cwd: get('--cwd') || process.cwd(),
    model: get('--model'),
    effort: get('--effort'),
    mode: get('--mode'),
    resume: get('--resume'),
    transcriptDir: get('--transcript-dir'),
    instructionsFile: get('--instructions-file'),
    query: get('--query'),
    ids: (get('--ids') ?? '').split(',').filter(Boolean),
  };
}

/** Says why on stderr — the host keeps the last lines for the post-mortem log. */
function warn(text: string): void {
  process.stderr.write(`[acp-bridge] ${text}\n`);
}

function writeOut(ev: Obj): void {
  process.stdout.write(JSON.stringify(ev) + '\n');
}

/** Line splitter for a decoded text stream. */
function lines(onLine: (line: string) => void): (chunk: string) => void {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  };
}

function agentEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // Set by the VS Code host to run this file on its own Node; the agent must not inherit it.
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

/**
 * Starts the agent's executable. On Windows `copilot` is an npm .cmd shim, which only a shell
 * resolves; the arguments are fixed flags and ids, so the shell has nothing to misread. One
 * command line instead of an argument list: Node deprecates the list with `shell` (DEP0190).
 */
function spawnCli(cli: string, args: string[], cwd: string): ChildProcessWithoutNullStreams {
  const env = agentEnv();
  if (process.platform !== 'win32') return spawn(cli, args, { cwd, env }) as ChildProcessWithoutNullStreams;
  const quote = (a: string) => (/[\s"]/.test(a) && !a.startsWith('"') ? `"${a.replace(/"/g, '\\"')}"` : a);
  return spawn([cli, ...args].map(quote).join(' '), { cwd, env, shell: true, windowsHide: true }) as ChildProcessWithoutNullStreams;
}

/** Runs the CLI to the end and returns what it printed. Never throws. */
function runCli(cli: string, args: string[], cwd: string, timeoutMs = 20_000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    let out = '';
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnCli(cli, args, cwd);
    } catch {
      return resolve({ code: null, out: '' });
    }
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c: string) => (out += c));
    child.stderr.resume();
    child.stdin.end();
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ code: null, out });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

/** The agent's ACP server and its JSON-RPC. */
class AcpClient {
  onNotification: (method: string, params: Obj) => void = () => undefined;
  onRequest: (id: number | string, method: string, params: Obj) => void = (id) => this.refuse(id, 'unsupported');
  onExit: (code: number | null) => void = () => undefined;

  private child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Obj) => void; reject: (e: RpcError) => void }>();

  constructor(agent: AgentProfile, cli: string, cwd: string, extra: string[] = []) {
    this.child = spawnCli(cli, [...agent.serve, ...extra], cwd);
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', lines((l) => this.receive(l)));
    this.child.stderr.on('data', (t: string) => process.stderr.write(t));
    this.child.stdin.on('error', () => undefined); // EPIPE: `close` below tells the story
    this.child.on('error', (e) => this.failAll(`could not start "${cli}": ${e.message}`));
    this.child.on('close', (code) => {
      this.failAll(`${agent.name} CLI exited (${code})`);
      this.onExit(code);
    });
  }

  initialize(): Promise<Obj> {
    return this.call('initialize', {
      protocolVersion: 1,
      // No file system and no terminal: the agent uses its own, under its own permission checks,
      // which are what the Cockpit's approval prompt surfaces. Forms are how it asks a question.
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {}, url: {} } },
      clientInfo: { name: 'tootega-cockpit', title: 'Tootega Cockpit', version: '1' },
    });
  }

  call(method: string, params: Obj = {}): Promise<Obj> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: Obj): void {
    this.send({ method, params });
  }

  reply(id: number | string, result: Obj): void {
    this.send({ id, result });
  }

  refuse(id: number | string, message: string): void {
    this.send({ id, error: { code: -32601, message } });
  }

  /** Closing stdin is how a stdio server is told to leave (the shell is not the server). */
  close(): void {
    this.child.stdin.end();
  }

  private send(msg: Obj): void {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  }

  private failAll(message: string): void {
    for (const p of this.pending.values()) p.reject(new RpcError(message));
    this.pending.clear();
  }

  private receive(line: string): void {
    let msg: Obj;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stderr.write(line + '\n'); // a stray log line: kept for the post-mortem
      return;
    }
    if (msg.method === undefined) {
      const p = this.pending.get(Number(msg.id));
      if (!p) return;
      this.pending.delete(Number(msg.id));
      const err = asObj(msg.error);
      if (msg.error) p.reject(new RpcError(str(err.message) || 'error', typeof err.code === 'number' ? err.code : undefined));
      else p.resolve(asObj(msg.result));
      return;
    }
    const params = asObj(msg.params);
    if (msg.id !== undefined) this.onRequest(msg.id as number | string, str(msg.method), params);
    else this.onNotification(str(msg.method), params);
  }
}

/** The agent's own words, plus the way out when it is about signing in. */
function readable(agent: AgentProfile, e: unknown): string {
  const err = e as RpcError;
  const message = readableError(err?.message ?? String(e));
  const auth = err?.code === -32000 || /authentication required|not (logged|signed) in|log ?in|sign in|unauthorized|\b401\b/i.test(message);
  return auth
    ? `${agent.name} is not signed in (${message}). Use Sign in in the Cockpit panel, then send the message again.`
    : `${agent.name}: ${message}`;
}

/** Where what is known about an agent between runs is kept (the `/` menu, the account's plan). */
function stateFile(agent: AgentProfile, name: string): string {
  return path.join(os.homedir(), '.claude', 'tootega', `${agent.id}-sessions`, name);
}

function readState<T>(agent: AgentProfile, name: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(stateFile(agent, name), 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function writeState(agent: AgentProfile, name: string, value: unknown): void {
  try {
    const file = stateFile(agent, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value), 'utf8');
  } catch (e) {
    warn(`${name} not saved: ${(e as Error).message}`);
  }
}

/** How the host's answer to an approval becomes the agent's. */
type Answer = (allow: boolean, always: boolean, response: Obj) => void;

class Bridge {
  private rpc: AcpClient;
  private tr: AcpTranslator;
  private agent: AgentProfile;
  private ready: Promise<void>;
  private failure: string | undefined;
  private sessionId = '';
  private policy: AcpPolicy;
  private instructions: string | undefined;
  private commands: string[];
  /** History replayed by `session/load` is the past, not this turn: it is not re-emitted. */
  private loading = false;
  private queue: unknown[][] = [];
  private draining = false;
  private running = false;
  private interrupted = false;
  private answers = new Map<string, Answer>();
  private transcript: string | undefined;

  constructor(private args: Args) {
    this.agent = args.agent;
    this.policy = acpPolicyFor(this.agent.id, args.mode);
    this.commands = readState<string[]>(this.agent, 'commands.json') ?? [];
    this.tr = new AcpTranslator(this.agent, writeOut, (ev) => this.writeTranscript(ev));
    if (args.instructionsFile) {
      try {
        // Read now: the host deletes the file when it stops this process.
        this.instructions = fs.readFileSync(args.instructionsFile, 'utf8');
      } catch (e) {
        warn(`instructions not read: ${(e as Error).message}`);
      }
    }
    this.rpc = new AcpClient(this.agent, args.cli, args.cwd, this.launchArgs());
    this.rpc.onNotification = (m, p) => this.notification(m, p);
    this.rpc.onRequest = (id, m, p) => this.request(id, m, p);
    // Ours ends with it: the host reads our exit as the engine's.
    this.rpc.onExit = (code) => process.exit(code ?? 1);
    this.ready = this.rpc.initialize().then(
      () => undefined,
      (e) => {
        this.failure = readable(this.agent, e);
        warn(this.failure);
      },
    );
  }

  /**
   * Copilot takes the effort when it starts, not per session. Not the model: a `--model` it
   * does not know breaks every session of the process, while the session option below refuses
   * it with a message.
   */
  private launchArgs(): string[] {
    const a = this.args;
    const out = [...this.policy.launch];
    if (this.agent.id === 'copilot' && a.effort && EFFORTS.includes(a.effort)) out.push('--reasoning-effort', a.effort);
    return out;
  }

  /**
   * Opens the session on the first message, not at startup: the host starts a process just to
   * fill the `/` menu, and a session per opened tab would litter the agent's list.
   */
  private async openSession(): Promise<void> {
    const a = this.args;
    const base: Obj = { cwd: a.cwd, mcpServers: [] };
    // Antigravity takes text to append to its system prompt; Copilot has no such door.
    if (this.instructions && this.agent.id === 'antigravity') {
      base._meta = { antigravity: { systemPrompt: { append: this.instructions } }, systemPrompt: { append: this.instructions } };
    }
    let r: Obj | undefined;
    if (a.resume) {
      this.loading = true;
      try {
        r = await this.rpc.call('session/load', { ...base, sessionId: a.resume });
        this.sessionId = a.resume;
      } catch (e) {
        const err = e as RpcError;
        // Only a session that is gone is replaced; any other failure must not cost the user
        // their conversation.
        if (err.code !== -32002 && !/not found|no such|unknown session/i.test(err.message)) throw e;
        this.tr.warning(`${this.agent.name} no longer has this conversation (${err.message}). A new one starts here, without its context.`);
      } finally {
        this.loading = false;
      }
    }
    if (!r) {
      r = await this.rpc.call('session/new', base);
      this.sessionId = str(r.sessionId);
    }
    if (!this.sessionId) throw new RpcError('the agent opened no session');
    this.transcript = a.transcriptDir ? path.join(a.transcriptDir, `${this.sessionId}.jsonl`) : undefined;
    const tier = str(asObj(asObj(asObj(r._meta).antigravity).tier).name);
    if (tier) writeState(this.agent, 'account.json', { plan: tier });
    const model = await this.applySettings(r);
    // The `/` menu arrives as a notification around the answer: give it a moment.
    for (let i = 0; i < 15 && !this.commandsFresh; i++) await new Promise((res) => setTimeout(res, 100));
    if (this.sessionId === a.resume) this.rewindNotice();
    this.tr.init({ sessionId: this.sessionId, cwd: a.cwd, model, permissionMode: a.mode, commands: this.commands });
    void this.reportLimits();
  }

  private commandsFresh = false;

  /** The mode, the model and the effort of the tab, in the session just opened. Returns the model. */
  private async applySettings(session: Obj): Promise<string> {
    const a = this.args;
    const set = (configId: string, value: string): Promise<boolean> =>
      this.rpc.call('session/set_config_option', { sessionId: this.sessionId, configId, value }).then(
        () => true,
        (e: Error) => {
          this.tr.warning(`${this.agent.name} did not accept ${configId} = ${value}: ${readableError(e.message)}`);
          return false;
        },
      );
    const options = new Map(((session.configOptions as Obj[]) ?? []).map((o) => [str(o.id), o]));
    const current = (id: string) => str(options.get(id)?.currentValue);
    const offers = (id: string, value: string) => ((options.get(id)?.options as Obj[]) ?? []).some((o) => o.value === value);
    if (str(asObj(session.modes).currentModeId) !== this.policy.modeId) {
      await this.rpc
        .call('session/set_mode', { sessionId: this.sessionId, modeId: this.policy.modeId })
        .catch((e: Error) => this.tr.warning(`${this.agent.name} did not enter the ${a.mode} mode: ${readableError(e.message)}`));
    }
    for (const [id, value] of Object.entries(this.policy.config)) {
      if (options.has(id) && current(id) !== value) await set(id, value);
    }
    let model = current('model');
    if (a.model && a.model !== model) {
      // Both agents publish their models as a session option once the account's catalogue is
      // known. Before that there is no door to pick one through, and saying so beats guessing.
      if (!options.has('model')) {
        this.tr.warning(`${this.agent.name} has not published its models yet, so "${a.model}" could not be selected: this conversation runs on its default.`);
      } else if (await set('model', a.model)) model = a.model;
    }
    // Not every model has every level: one it lacks is left at the model's own.
    if (a.effort && offers('thought_level', a.effort) && current('thought_level') !== a.effort) await set('thought_level', a.effort);
    return model || this.agent.id;
  }

  /**
   * A rewind cut our transcript, but ACP has no way to cut the agent's own conversation: it
   * still remembers what was removed from the screen. Said once, instead of pretending.
   */
  private rewindNotice(): void {
    if (!this.transcript) return;
    let turnId = '';
    try {
      for (const line of fs.readFileSync(this.transcript, 'utf8').split('\n')) {
        if (!line.includes(REWIND)) continue;
        const o = JSON.parse(line) as Obj;
        if (o.subtype === REWIND) turnId = str(o.codexTurnId);
        else if (o.subtype === REWIND_DONE) turnId = '';
      }
    } catch {
      return;
    }
    if (!turnId) return;
    this.tr.warning(`${this.agent.name} cannot forget messages: the ones removed by the rewind are gone from this view, but the agent still remembers them.`);
    this.writeTranscript({ type: 'system', subtype: REWIND_DONE, codexTurnId: turnId });
  }

  /** Fills the limit meters. Only Antigravity publishes its quota in a form a meter can read. */
  private async reportLimits(): Promise<void> {
    if (this.agent.id !== 'antigravity') return;
    const groups = await quotaGroups(this.args.cli, this.args.cwd);
    // Each group of models has its own quota; the meters show the one this tab is spending.
    const third = /^(claude|gpt)/i.test(this.tr.model);
    const group = groups.find((g) => /claude|gpt/i.test(g.name) === third) ?? groups[0];
    if (group) rateLimitEvents(group.buckets).forEach(writeOut);
  }

  // ---- stream-json from the host ----

  fromHost(line: string): void {
    let msg: Obj;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.type === 'user') {
      const content = asObj(msg.message).content;
      this.queue.push(Array.isArray(content) ? content : [{ type: 'text', text: String(content ?? '') }]);
      void this.drain();
    } else if (msg.type === 'control_request') {
      void this.control(str(msg.request_id), str(asObj(msg.request).subtype));
    } else if (msg.type === 'control_response') {
      const resp = asObj(msg.response);
      const id = str(resp.request_id);
      const answer = this.answers.get(id);
      if (!answer) return;
      this.answers.delete(id);
      const r = asObj(resp.response);
      answer(r.behavior === 'allow', Array.isArray(r.updatedPermissions) && r.updatedPermissions.length > 0, r);
    }
  }

  private async control(id: string, subtype: string): Promise<void> {
    const ok = (response: Obj) =>
      writeOut({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
    if (subtype === 'initialize') {
      await this.ready;
      ok({ commands: this.commands });
    } else if (subtype === 'interrupt') {
      this.interrupt();
      ok({});
    } else {
      writeOut({
        type: 'control_response',
        response: { subtype: 'error', request_id: id, error: `unsupported by the ${this.agent.name} engine: ${subtype}` },
      });
    }
  }

  private interrupt(): void {
    this.queue = []; // queued messages belong to the turn being stopped
    for (const [id, answer] of [...this.answers]) {
      this.answers.delete(id);
      answer(false, false, {});
    }
    if (!this.running) return;
    this.interrupted = true;
    if (this.sessionId) this.rpc.notify('session/cancel', { sessionId: this.sessionId });
  }

  /**
   * Runs what is queued, one prompt at a time. ACP has no agreed way to add to a running turn,
   * so a message sent meanwhile waits for its own, as a queued one does in the Claude CLI.
   */
  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      await this.ready;
      while (this.queue.length) {
        const content = this.queue.shift()!;
        this.tr.beginTurn();
        this.interrupted = false;
        this.feedback = undefined;
        this.running = true;
        const { stop, error } = await this.run(content);
        this.running = false;
        // The host closed an interrupted turn when the user pressed Stop. A `result` for it now
        // would close the NEXT one, which may already be waiting in the queue.
        if (this.interrupted) this.tr.settle('Interrupted.', true);
        else this.tr.endTurn(stop, error);
        void this.reportLimits();
      }
    } finally {
      this.draining = false;
    }
  }

  private async run(content: unknown[]): Promise<{ stop?: string; error?: string }> {
    try {
      if (this.failure) return { error: this.failure };
      if (!this.sessionId) await this.openSession();
      if (/^\/compact(\s|$)/.test(textIn(content).trim())) {
        this.tr.compactStarted();
        try {
          const resp = await this.prompt(content);
          this.tr.compactEnded();
          return { stop: resp.stopReason };
        } catch (e) {
          this.tr.compactEnded(readable(this.agent, e));
          throw e;
        }
      }
      let next = content;
      for (;;) {
        // What follows a plan was not typed as a prompt: recorded as such, it would shift the
        // prompts a rewind counts.
        const resp = await this.prompt(next, next !== content);
        const stop = resp.stopReason;
        if (this.interrupted) return { stop };
        // A denial the user explained: the agent hears why in the same turn.
        const feedback = this.feedback;
        this.feedback = undefined;
        if (feedback) {
          next = [{ type: 'text', text: feedback }];
          continue;
        }
        // Copilot does not always save its plan where it can be seen: its answer is the plan then.
        const plan = this.policy.plan ? (this.tr.plan ?? (this.agent.id === 'copilot' ? this.tr.said.trim() : '')) : '';
        if (!plan) return { stop };
        const answer = await this.approvePlan(plan);
        if (this.interrupted) return { stop };
        this.tr.plan = undefined;
        if (answer.approved) {
          this.policy = acpPolicyFor(this.agent.id, 'default');
          await this.rpc.call('session/set_mode', { sessionId: this.sessionId, modeId: this.policy.modeId });
          next = [{ type: 'text', text: 'The plan is approved. Implement it.' }];
        } else if (answer.feedback) next = [{ type: 'text', text: answer.feedback }];
        else return { stop };
      }
    } catch (e) {
      return { error: readable(this.agent, e) };
    }
  }

  private async prompt(content: unknown[], meta = false): Promise<AcpPromptResponse> {
    this.tr.userMessage(content, randomUUID(), meta);
    const resp = (await this.rpc.call('session/prompt', { sessionId: this.sessionId, prompt: this.promptOf(content) })) as AcpPromptResponse;
    if (resp.stopReason === 'cancelled' && !this.feedback) this.interrupted = true;
    this.tr.promptEnded(resp);
    return resp;
  }

  /** Claude content blocks → ACP content blocks. */
  private promptOf(content: unknown[]): Obj[] {
    const out: Obj[] = [];
    for (const b of content) {
      const block = asObj(b);
      if (block.type === 'text') out.push({ type: 'text', text: str(block.text) });
      else if (block.type === 'image') {
        const src = asObj(block.source);
        if (src.type === 'base64' && src.data) out.push({ type: 'image', mimeType: str(src.media_type) || 'image/png', data: str(src.data) });
      }
    }
    return out;
  }

  // ---- from the agent ----

  private notification(method: string, params: Obj): void {
    if (method !== 'session/update') return;
    const u = asObj(params.update);
    if (u.sessionUpdate === 'available_commands_update') {
      const names = ((u.availableCommands as Obj[]) ?? []).map((c) => str(c?.name)).filter(Boolean);
      if (names.length) {
        this.commands = names;
        this.commandsFresh = true;
        writeState(this.agent, 'commands.json', names);
      }
      return;
    }
    if (this.loading) return;
    this.tr.update(u);
  }

  /** Something the agent needs the user for. */
  private request(id: number | string, method: string, p: Obj): void {
    const key = `${this.agent.id}_req_${id}`;
    if (method === 'session/request_permission') {
      const options = (p.options as AcpPermissionOption[]) ?? [];
      const call = asObj(p.toolCall) as unknown as AcpToolCall;
      const reply = (allow: boolean, always = false) => this.rpc.reply(id, { outcome: permissionOutcome(options, allow, always) });
      // The agent saving its own plan is not a change to approve: the plan is, afterwards.
      if (planOfCall(call)) {
        this.tr.announce(call);
        return reply(true);
      }
      if (this.policy.denyAll) return reply(false);
      const tool = this.tr.announce(call);
      if (this.policy.plan && call.kind === 'edit') return reply(false);
      if (this.policy.autoAcceptEdits && editStaysIn(call, this.args.cwd, path.relative)) return reply(true);
      const always = options.some((o) => o.kind === 'allow_always');
      this.ask(key, tool, { toolUseId: call.toolCallId, always }, (allow, forever, r) => {
        reply(allow, forever);
        if (!allow) this.passFeedback(r);
      });
      return;
    }
    if (method === 'elicitation/create') {
      const reply = (action: string, content?: Obj) => this.rpc.reply(id, content ? { action, content } : { action });
      if (p.mode === 'url') {
        this.ask(key, { name: 'OpenLink', input: { url: str(p.url) } }, { description: str(p.message) }, (allow) => reply(allow ? 'accept' : 'decline'));
        return;
      }
      const fields = fieldsOfSchema(p.requestedSchema, str(p.message));
      if (!fields.length) {
        this.ask(key, { name: 'Confirm', input: {} }, { description: str(p.message) }, (allow) => reply(allow ? 'accept' : 'decline', allow ? {} : undefined));
        return;
      }
      this.askQuestions(key, fields.map((f) => f.question), (texts) => {
        const content = contentOfAnswers(fields, texts);
        reply(content ? 'accept' : 'decline', content);
      });
      return;
    }
    this.rpc.refuse(id, `unsupported by the Cockpit: ${method}`);
  }

  private ask(
    key: string,
    tool: ToolView,
    opts: { toolUseId?: string; title?: string; description?: string; always?: boolean },
    answer: Answer,
  ): void {
    this.answers.set(key, answer);
    this.tr.permission(key, tool, opts);
  }

  private askQuestions(key: string, questions: Question[], answer: (texts: string[]) => void): void {
    this.ask(key, { name: 'AskUserQuestion', input: { questions } }, {}, (_allow, _always, r) => {
      // Keyed by the question's text, as the Claude tool defines it.
      const given = asObj(asObj(r.updatedInput).answers);
      answer(questions.map((q) => str(given[q.question])));
    });
  }

  private approvePlan(plan: string): Promise<{ approved: boolean; feedback?: string }> {
    return new Promise((resolve) => {
      this.ask(`${this.agent.id}_plan_${randomUUID()}`, { name: 'ExitPlanMode', input: { plan } }, {}, (allow, _always, r) =>
        resolve({ approved: allow, feedback: feedbackOf(r) }));
    });
  }

  private feedback: string | undefined;

  /** An ACP denial carries no text: what the user typed is sent when the prompt it stopped ends. */
  private passFeedback(r: Obj): void {
    const text = feedbackOf(r);
    if (text && !this.interrupted) this.feedback = text;
  }

  private writeTranscript(ev: Obj): void {
    if (!this.transcript) return;
    try {
      fs.mkdirSync(path.dirname(this.transcript), { recursive: true });
      const line = { ...ev, uuid: randomUUID(), timestamp: new Date().toISOString() };
      fs.appendFileSync(this.transcript, JSON.stringify(line) + '\n', 'utf8');
    } catch (e) {
      warn(`transcript write failed: ${(e as Error).message}`);
    }
  }

  shutdown(): void {
    this.rpc.onExit = () => process.exit(0);
    this.rpc.close();
    setTimeout(() => process.exit(0), 3000).unref();
  }
}

function textIn(content: unknown[]): string {
  return content.map((b) => str(asObj(b).text)).join('');
}

function feedbackOf(r: Obj): string | undefined {
  const text = str(r.message).trim();
  return text && text !== PLAIN_DENIAL ? text : undefined;
}

// ---- --query: what the hosts' panels show about the agent ----

interface QuotaGroup {
  name: string;
  buckets: (QuotaBucket & { name?: string })[];
}

/** `agy usage --json`: the account's quota, per group of models. */
async function quotaGroups(cli: string, cwd: string): Promise<QuotaGroup[]> {
  const { out } = await runCli(cli, ['usage', '--json'], cwd);
  try {
    const groups = asObj(asObj(asObj(JSON.parse(out)).command).data).groups;
    return Array.isArray(groups) ? (groups as QuotaGroup[]).filter((g) => Array.isArray(g?.buckets)) : [];
  } catch {
    return [];
  }
}

/**
 * Copilot's account is not part of ACP: it is answered by the server its own SDK talks to
 * (`copilot --headless`, JSON-RPC framed by Content-Length), with no session and nothing spent.
 * One answer per method, undefined for the ones it refused or did not get to. Never throws.
 */
function askCopilot(cli: string, cwd: string, methods: string[], timeoutMs = 15_000): Promise<(Obj | undefined)[]> {
  return new Promise((resolve) => {
    const answers: (Obj | undefined)[] = methods.map(() => undefined);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnCli(cli, ['--headless', '--no-auto-update', '--stdio'], cwd);
    } catch {
      return resolve(answers);
    }
    let left = methods.length;
    let buf = Buffer.alloc(0);
    const done = () => {
      clearTimeout(timer);
      child.stdin.end(); // how a stdio server is told to leave
      resolve(answers);
    };
    const timer = setTimeout(() => {
      warn('copilot account: timeout');
      child.kill();
      done();
    }, timeoutMs);
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    child.on('error', done);
    child.on('close', done);
    child.stdout.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const head = buf.indexOf('\r\n\r\n');
        if (head < 0) return;
        const size = Number(/content-length:\s*(\d+)/i.exec(buf.subarray(0, head).toString('ascii'))?.[1]);
        if (!Number.isFinite(size)) return done(); // not the framing we know
        if (buf.length < head + 4 + size) return;
        const body = buf.subarray(head + 4, head + 4 + size).toString('utf8');
        buf = buf.subarray(head + 4 + size);
        let msg: Obj;
        try {
          msg = JSON.parse(body);
        } catch {
          continue;
        }
        const i = Number(msg.id) - 1;
        if (msg.method !== undefined || !(i >= 0 && i < methods.length)) continue;
        if (msg.error) warn(`copilot ${methods[i]}: ${str(asObj(msg.error).message)}`);
        else answers[i] = asObj(msg.result);
        if (--left === 0) return done();
      }
    });
    methods.forEach((method, i) => {
      const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: i + 1, method, params: {} }), 'utf8');
      child.stdin.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]));
    });
  });
}

async function accountOf(args: Args): Promise<Obj> {
  if (args.agent.id === 'antigravity') {
    const { code, out } = await runCli(args.cli, ['login', '--status'], args.cwd);
    const who = /Signed in as (\S+)\s*(?:\(([^)]*)\))?/i.exec(out);
    return {
      loggedIn: code === 0,
      authMethod: code === 0 ? who?.[2] || 'Google' : undefined,
      email: who?.[1],
      plan: code === 0 ? readState<{ plan?: string }>(args.agent, 'account.json')?.plan : undefined,
    };
  }
  // Copilot has no status command: a session that opens is the proof. It keeps no empty session.
  const rpc = new AcpClient(args.agent, args.cli, args.cwd);
  try {
    await rpc.initialize();
    await rpc.call('session/new', { cwd: args.cwd, mcpServers: [] });
    return { loggedIn: true, authMethod: 'GitHub' };
  } catch (e) {
    warn(`account: ${(e as Error).message}`);
    return { loggedIn: false };
  } finally {
    rpc.close();
  }
}

async function usageOf(args: Args): Promise<Obj> {
  if (args.agent.id !== 'antigravity') {
    const [account, [quota, auth]] = await Promise.all([
      accountOf(args),
      askCopilot(args.cli, args.cwd, ['account.getQuota', 'account.getCurrentAuth']),
    ]);
    if (!account.loggedIn) return account;
    const buckets = planBuckets(quota?.quotaSnapshots);
    return {
      ...account,
      plan: copilotPlan(asObj(asObj(auth?.authInfo).copilotUser)),
      planBuckets: buckets.length ? buckets : undefined,
      error: quota ? undefined : 'quota not available',
    };
  }
  const account = await accountOf(args);
  if (!account.loggedIn) return account;
  const groups = await quotaGroups(args.cli, args.cwd);
  if (!groups.length) return { ...account, error: 'quota not available' };
  const bucket = (b: QuotaBucket) => ({ usedPct: Math.min(1, Math.max(0, 1 - (b.remaining_fraction ?? 1))), resetsAt: b.reset_time || undefined });
  const [main, ...rest] = groups;
  const short = main.buckets.find((b) => b.window === '5h');
  const long = main.buckets.find((b) => b.window !== '5h');
  return {
    ...account,
    fiveHour: short && bucket(short),
    sevenDay: long && bucket(long),
    weeklyScoped: rest.flatMap((g) => g.buckets.filter((b) => b.window !== '5h').map((b) => ({ label: g.name, ...bucket(b) }))),
  };
}

async function mcpOf(args: Args): Promise<Obj> {
  if (args.agent.id === 'copilot') {
    const { out } = await runCli(args.cli, ['mcp', 'list', '--json'], args.cwd);
    try {
      const servers = Object.entries(asObj(asObj(JSON.parse(out)).mcpServers)).map(([name, v]) => {
        const s = asObj(v);
        const url = str(s.url);
        return {
          name,
          status: s.disabled === true ? 'disabled' : 'unknown',
          connected: false,
          target: url || str(s.command) || undefined,
          transport: url ? 'HTTP' : s.command ? 'stdio' : str(s.type) || undefined,
          tools: [],
        };
      });
      return { servers };
    } catch {
      return { servers: [] };
    }
  }
  // Antigravity prints a plain list: one server per line, its name first.
  const { out } = await runCli(args.cli, ['mcp', 'list'], args.cwd);
  const servers = out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^no mcp servers|^configured|^name\b|^[-=]+$/i.test(l))
    .map((l) => {
      const [name, ...rest] = l.split(/\s+/);
      const detail = rest.join(' ');
      return {
        name: name.replace(/:$/, ''),
        status: /disabled/i.test(detail) ? 'disabled' : 'unknown',
        connected: false,
        target: detail || undefined,
        tools: [],
      };
    });
  return { servers };
}

async function query(args: Args): Promise<Obj> {
  switch (args.query) {
    case 'models': {
      if (args.agent.id === 'antigravity') {
        const { out } = await runCli(args.cli, ['models'], args.cwd);
        return { models: modelsOfList(out) };
      }
      // Copilot's catalogue is an option of a session. It keeps no empty session, so asking
      // leaves nothing behind; and it has none to show until the account's models are known.
      const rpc = new AcpClient(args.agent, args.cli, args.cwd);
      try {
        await rpc.initialize();
        const s = await rpc.call('session/new', { cwd: args.cwd, mcpServers: [] });
        return { models: modelsOfOption(((s.configOptions as Obj[]) ?? []).find((o) => o?.id === 'model')) };
      } finally {
        rpc.close();
      }
    }
    case 'account':
      return accountOf(args);
    case 'usage':
      return usageOf(args);
    case 'mcp':
      return mcpOf(args);
    case 'delete': {
      // Copilot has no command that deletes a session: only our copy goes.
      if (args.agent.id !== 'antigravity' || !args.ids.length) return { deleted: 0 };
      const { code } = await runCli(args.cli, ['conversations', 'clean', '--yes', ...args.ids], args.cwd);
      return { deleted: code === 0 ? args.ids.length : 0 };
    }
    default:
      throw new RpcError(`unknown query: ${args.query}`);
  }
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (args.query) {
    query(args).then(
      (r) => process.stdout.write(JSON.stringify(r) + '\n', () => process.exit(0)),
      (e: Error) => process.stdout.write(JSON.stringify({ error: e.message }) + '\n', () => process.exit(1)),
    );
    return;
  }
  const bridge = new Bridge(args);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', lines((l) => bridge.fromHost(l)));
  // The host closed our stdin: the tab is gone or the engine is being swapped.
  process.stdin.on('end', () => bridge.shutdown());
}

main();
