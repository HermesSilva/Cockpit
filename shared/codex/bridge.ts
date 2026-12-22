// codex-bridge: a process that speaks the Claude Code stream-json contract on its own
// stdin/stdout and drives `codex app-server` (JSON-RPC over stdio) behind it.
//
// Both Cockpits spawn this instead of `claude` when a tab runs on Codex — the VS Code host with
// its own Node (`process.execPath` + ELECTRON_RUN_AS_NODE), the Visual Studio host with the
// `node` on PATH. One Node script on purpose: the translation exists once, not once in
// TypeScript and again in C#.
//
//   node codex-bridge.js --codex <path> --cwd <dir> [--model <id>] [--effort <level>]
//        [--mode <claude permission mode>] [--resume <thread id>] [--transcript-dir <dir>]
//        [--instructions-file <file>] [--agents] [--skills-off <a,b>]
//   node codex-bridge.js --codex <path> --cwd <dir> --query models|account|usage|mcp|delete
//        [--ids <a,b>]   one JSON line on stdout, then exit: what the hosts' panels need.
//
// Input (stdin, one JSON per line, the Claude shapes):
//   {type:'user', message:{content:[text|image blocks]}}    → turn/start, or turn/steer mid-turn
//   {type:'control_request', request:{subtype:'interrupt'}}  → turn/interrupt
//   {type:'control_response', response:{request_id, response}} → answers an approval
// Output (stdout): the events of shared/events.ts, produced by `CodexTranslator`.
//
// Each conversation is also written to `<transcript-dir>/<thread id>.jsonl`, in the Claude
// transcript shape, so the hosts list and repaint it with the parser they already have. Codex
// keeps its own copy (what `thread/resume` reads).
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  CodexTranslator,
  asObj,
  changesOf,
  codexPolicyFor,
  isShortWindow,
  rateLimitEvents,
  sandboxPolicyFor,
  str,
  toolOfPatch,
  toolsOfItem,
  unwrapCommand,
  type CodexItem,
  type CodexPolicy,
  type CodexRateLimits,
  type CodexRateWindow,
  type CodexTokenUsage,
} from './translator';

type Obj = Record<string, unknown>;

/** Line the hosts leave in a transcript they cut (rewind): the turn Codex must drop too. */
const REWIND = 'codex_rewind';
const REWIND_DONE = 'codex_rewind_done';
/** What the hosts send as the reason of a denial with no feedback typed. */
const PLAIN_DENIAL = 'Denied by user';

interface Args {
  codex: string;
  cwd: string;
  model?: string;
  effort?: string;
  mode?: string;
  resume?: string;
  transcriptDir?: string;
  instructionsFile?: string;
  agents: boolean;
  skillsOff: string[];
  query?: string;
  ids: string[];
}

function parseArgs(argv: string[]): Args {
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
  };
  return {
    codex: get('--codex') || 'codex',
    cwd: get('--cwd') || process.cwd(),
    model: get('--model'),
    effort: get('--effort'),
    mode: get('--mode'),
    resume: get('--resume'),
    transcriptDir: get('--transcript-dir'),
    instructionsFile: get('--instructions-file'),
    agents: argv.includes('--agents'),
    skillsOff: (get('--skills-off') ?? '').split(',').filter(Boolean),
    query: get('--query'),
    ids: (get('--ids') ?? '').split(',').filter(Boolean),
  };
}

/** Says why on stderr — the host keeps the last lines for the post-mortem log. */
function warn(text: string): void {
  process.stderr.write(`[codex-bridge] ${text}\n`);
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

class RpcError extends Error {}

/** `codex app-server` and its JSON-RPC. */
class AppServer {
  onNotification: (method: string, params: Obj) => void = () => undefined;
  onRequest: (id: number | string, method: string, params: Obj) => void = (id) =>
    this.refuse(id, 'unsupported');
  onExit: (code: number | null) => void = () => undefined;

  private child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Obj) => void; reject: (e: RpcError) => void }>();

  constructor(codex: string, cwd: string) {
    const env = { ...process.env };
    // Set by the VS Code host to run this file on its own Node; Codex must not inherit it.
    delete env.ELECTRON_RUN_AS_NODE;
    // On Windows `codex` is an npm .cmd shim, which only a shell resolves. One command line
    // instead of an argument list: Node deprecates the list together with `shell` (DEP0190).
    const exe = /\s/.test(codex) && !codex.startsWith('"') ? `"${codex}"` : codex;
    this.child = (
      process.platform === 'win32'
        ? spawn(`${exe} app-server`, { cwd, env, shell: true, windowsHide: true })
        : spawn(codex, ['app-server'], { cwd, env })
    ) as ChildProcessWithoutNullStreams;
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', lines((l) => this.receive(l)));
    this.child.stderr.on('data', (t: string) => process.stderr.write(t));
    this.child.stdin.on('error', () => undefined); // EPIPE: `close` below tells the story
    this.child.on('error', (e) => this.failAll(`could not start "${codex}": ${e.message}`));
    this.child.on('close', (code) => {
      this.failAll(`Codex CLI exited (${code})`);
      this.onExit(code);
    });
  }

  async initialize(): Promise<void> {
    await this.call('initialize', {
      clientInfo: { name: 'tootega-cockpit', title: 'Tootega Cockpit', version: '1' },
      // Plan mode and thread/revert are behind this flag.
      capabilities: { experimentalApi: true },
    });
    this.send({ method: 'initialized' });
  }

  call(method: string, params: Obj = {}): Promise<Obj> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  reply(id: number | string, result: Obj): void {
    this.send({ id, result });
  }

  refuse(id: number | string, message: string): void {
    this.send({ id, error: { code: -32601, message } });
  }

  /** Closing stdin is how a stdio app-server is told to leave (the shell is not the server). */
  close(): void {
    this.child.stdin.end();
  }

  private send(msg: Obj): void {
    this.child.stdin.write(JSON.stringify(msg) + '\n');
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
      if (msg.error) p.reject(new RpcError(str(asObj(msg.error).message) || 'error'));
      else p.resolve(asObj(msg.result));
      return;
    }
    const params = asObj(msg.params);
    if (msg.id !== undefined) this.onRequest(msg.id as number | string, str(msg.method), params);
    else this.onNotification(str(msg.method), params);
  }
}

/** Codex's own words, plus the way out when it is about signing in. */
function readable(message: string): string {
  const auth = /sign(ed)? in again|log ?in|not (logged|signed) in|unauthorized|\b401\b|api key/i.test(message);
  return auth
    ? `Codex is not signed in (${message}) Use Sign in in the Cockpit panel (it runs \`codex login\`), then send the message again.`
    : `Codex: ${message}`;
}

interface Skill {
  name: string;
  path: string;
  description: string;
  scope: string;
  enabled: boolean;
}

interface Turn {
  id?: string;
  done: (error: string | undefined) => void;
  interrupted?: boolean;
}

/** How the host's answer to an approval becomes Codex's. */
type Answer = (allow: boolean, always: boolean, response: Obj) => void;

class Bridge {
  private rpc: AppServer;
  private tr: CodexTranslator;
  private ready: Promise<void>;
  private failure: string | undefined;
  private threadId = '';
  private model = '';
  private policy: CodexPolicy;
  private instructions: string | undefined;
  private skills: Skill[] = [];
  private queue: unknown[][] = [];
  private draining = false;
  private turn: Turn | undefined;
  private answers = new Map<string, Answer>();
  private items = new Map<string, CodexItem>();
  /** Subagent thread → the card of the call that spawned it. */
  private children = new Map<string, string>();
  private transcript: string | undefined;

  constructor(private args: Args) {
    this.policy = codexPolicyFor(args.mode);
    this.tr = new CodexTranslator(writeOut, (ev) => this.writeTranscript(ev));
    if (args.instructionsFile) {
      try {
        // Read now: the host deletes the file when it stops this process. The directives name
        // Claude's question tool; Codex's equivalent has another name.
        this.instructions = fs.readFileSync(args.instructionsFile, 'utf8').replace(/AskUserQuestion/g, 'request_user_input');
      } catch (e) {
        warn(`instructions not read: ${(e as Error).message}`);
      }
    }
    this.rpc = new AppServer(args.codex, args.cwd);
    this.rpc.onNotification = (m, p) => this.notification(m, p);
    this.rpc.onRequest = (id, m, p) => this.request(id, m, p);
    // Ours ends with it: the host reads our exit as the engine's.
    this.rpc.onExit = (code) => process.exit(code ?? 1);
    this.ready = this.start();
  }

  private async start(): Promise<void> {
    try {
      await this.rpc.initialize();
      const r = await this.rpc.call('skills/list', { cwds: [this.args.cwd] }).catch(() => ({}) as Obj);
      const seen = new Set<string>();
      for (const entry of (r.data as Obj[]) ?? []) {
        for (const s of (entry.skills as Skill[]) ?? []) {
          if (!s?.name || seen.has(s.name)) continue;
          seen.add(s.name);
          this.skills.push(s);
        }
      }
    } catch (e) {
      this.failure = readable((e as Error).message);
      warn(this.failure);
    }
  }

  private usableSkills(): Skill[] {
    return this.skills.filter((s) => s.enabled && !this.args.skillsOff.includes(s.name));
  }

  private commands(): string[] {
    return ['compact', ...this.usableSkills().map((s) => s.name)];
  }

  /**
   * Opens the thread on the first message, not at startup: the host starts a process just to
   * fill the `/` menu, and a thread per opened tab would litter the list with empty ones.
   */
  private async openThread(): Promise<void> {
    const a = this.args;
    const params: Obj = {
      cwd: a.cwd,
      model: a.model ?? null,
      approvalPolicy: this.policy.approvalPolicy,
      approvalsReviewer: this.policy.approvalsReviewer,
      sandbox: this.policy.sandbox,
      developerInstructions: this.instructions ?? null,
      config: {
        // Off = no spawn tool at all, whatever multi-agent runtime the model declares.
        'agents.enabled': a.agents,
        // Outside plan mode Codex only offers its question tool behind this flag.
        'features.default_mode_request_user_input': true,
        suppress_unstable_features_warning: true,
        ...(a.skillsOff.length ? { 'skills.config': a.skillsOff.map((name) => ({ name, enabled: false })) } : {}),
      },
    };
    let r: Obj | undefined;
    if (a.resume) {
      try {
        r = await this.rpc.call('thread/resume', { ...params, threadId: a.resume, excludeTurns: true });
      } catch (e) {
        const why = (e as Error).message;
        // Only a thread that is gone is replaced; any other failure must not cost the user
        // their conversation.
        if (!/no rollout found|not found/i.test(why)) throw e;
        this.tr.warning(`Codex no longer has this conversation (${why}). A new one starts here, without its context.`);
      }
    }
    r ??= await this.rpc.call('thread/start', params);
    this.threadId = str(asObj(r.thread).id);
    this.model = str(r.model);
    this.transcript = a.transcriptDir ? path.join(a.transcriptDir, `${this.threadId}.jsonl`) : undefined;
    if (this.threadId === a.resume) await this.applyRewind();
    this.tr.init({
      sessionId: this.threadId,
      cwd: a.cwd,
      model: this.model,
      permissionMode: a.mode,
      commands: this.commands(),
      skills: this.usableSkills().map((s) => s.name),
    });
    // Fills the limit meters now instead of after the first turn. Not worth failing for.
    void this.rpc.call('account/rateLimits/read').then(
      (l) => rateLimitEvents(l.rateLimits as CodexRateLimits).forEach(writeOut),
      () => undefined,
    );
  }

  /** A rewind cut our transcript while Codex was not running: its thread is cut here. */
  private async applyRewind(): Promise<void> {
    if (!this.transcript) return;
    let turnId = '';
    try {
      for (const line of fs.readFileSync(this.transcript, 'utf8').split('\n')) {
        if (!line.includes(REWIND)) continue;
        const o = JSON.parse(line) as Obj;
        // Two rewinds in a row: the last cut is the earliest turn, and it covers the other.
        if (o.subtype === REWIND) turnId = str(o.codexTurnId);
        else if (o.subtype === REWIND_DONE) turnId = '';
      }
    } catch {
      return;
    }
    if (!turnId) return;
    try {
      await this.rpc.call('thread/revert', { threadId: this.threadId, beforeTurnId: turnId });
    } catch (e) {
      // Going on would answer with the very messages the user removed from the screen.
      throw new RpcError(`the rewind could not be applied to the Codex conversation: ${(e as Error).message}`);
    }
    this.writeTranscript({ type: 'system', subtype: REWIND_DONE, codexTurnId: turnId });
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
      void this.dispatch();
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
      ok({ commands: this.commands() });
    } else if (subtype === 'interrupt') {
      this.interrupt();
      ok({});
    } else if (subtype === 'get_context_usage') {
      await this.ready;
      ok(this.skillUsage());
    } else {
      writeOut({
        type: 'control_response',
        response: { subtype: 'error', request_id: id, error: `unsupported by the Codex engine: ${subtype}` },
      });
    }
  }

  /** The Skills panel's data, in the shape of the Claude CLI's `get_context_usage`. */
  private skillUsage(): Obj {
    const cost = (s: Skill) => Math.ceil((s.name.length + s.description.length + s.path.length) / 4);
    const source = (scope: string) =>
      scope === 'user' ? 'userSettings' : scope === 'repo' ? 'projectSettings' : 'built-in';
    const on = this.usableSkills();
    return {
      skills: {
        totalSkills: this.skills.length,
        includedSkills: on.length,
        tokens: on.reduce((n, s) => n + cost(s), 0),
        skillFrontmatter: this.skills.map((s) => ({ name: s.name, source: source(s.scope), tokens: cost(s) })),
      },
    };
  }

  private interrupt(): void {
    this.queue = []; // queued messages belong to the turn being stopped
    for (const [id, answer] of [...this.answers]) {
      this.answers.delete(id);
      answer(false, false, {});
    }
    const t = this.turn;
    if (!t) return;
    t.interrupted = true;
    if (t.id) this.stopTurn(t.id);
  }

  private stopTurn(turnId: string): void {
    this.rpc.call('turn/interrupt', { threadId: this.threadId, turnId }).catch((e: Error) => warn(e.message));
  }

  /**
   * A message sent while a turn runs is steered into it, as the Claude CLI does with queued
   * input. What cannot be steered (`/compact`, a turn just ending) waits for its own turn.
   */
  private async dispatch(): Promise<void> {
    const t = this.turn;
    if (t?.id && !t.interrupted && this.queue.length === 1 && !this.isCompact(this.queue[0])) {
      const content = this.queue.shift()!;
      try {
        await this.rpc.call('turn/steer', {
          threadId: this.threadId,
          expectedTurnId: t.id,
          input: this.inputOf(content),
        });
        this.tr.userMessage(content, t.id);
        return;
      } catch (e) {
        warn(`steer refused, queued: ${(e as Error).message}`);
        this.queue.unshift(content);
      }
    }
    await this.drain();
  }

  /** Runs what is queued, one turn at a time. */
  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      await this.ready;
      while (this.queue.length) {
        const content = this.queue.shift()!;
        this.tr.beginTurn();
        const { error, interrupted } = await this.run(content);
        // The host closed an interrupted turn when the user pressed Stop. A `result` for it
        // now would close the NEXT one, which may already be waiting in the queue.
        if (interrupted) this.tr.settle('Interrupted.', true);
        else this.tr.endTurn(error);
      }
    } finally {
      this.draining = false;
    }
  }

  private async run(content: unknown[]): Promise<{ error?: string; interrupted?: boolean }> {
    const turn: Turn = { done: () => undefined };
    this.turn = turn;
    try {
      if (this.failure) return { error: this.failure };
      if (!this.threadId) await this.openThread();
      if (this.isCompact(content)) {
        // Codex's compaction takes no instructions: the text after `/compact` has nowhere to go.
        this.tr.manualCompaction = true;
        const error = await this.turnOf(turn, content, () =>
          this.rpc.call('thread/compact/start', { threadId: this.threadId }),
        );
        return { error, interrupted: turn.interrupted };
      }
      let next = content;
      for (;;) {
        // What follows a plan was not typed as a prompt: recorded as such, it would shift the
        // prompts a rewind counts.
        const error = await this.turnOf(turn, next, () => this.startTurn(next), next !== content);
        if (error || turn.interrupted || !this.policy.plan || !this.tr.plan) {
          return { error, interrupted: turn.interrupted };
        }
        const answer = await this.approvePlan(this.tr.plan);
        if (turn.interrupted) return { interrupted: true };
        this.tr.plan = undefined;
        if (answer.approved) {
          this.policy = codexPolicyFor('default');
          next = [{ type: 'text', text: 'Implement the plan.' }];
        } else if (answer.feedback) next = [{ type: 'text', text: answer.feedback }];
        else return {};
      }
    } catch (e) {
      return { error: readable((e as Error).message), interrupted: turn.interrupted };
    } finally {
      this.tr.manualCompaction = false;
      this.turn = undefined;
    }
  }

  /** Starts a turn and waits for its `turn/completed`. Resolves with the error text, if any. */
  private async turnOf(
    turn: Turn,
    content: unknown[],
    start: () => Promise<Obj>,
    meta = false,
  ): Promise<string | undefined> {
    turn.id = undefined;
    const done = new Promise<string | undefined>((resolve) => (turn.done = resolve));
    const r = await start();
    const id = str(asObj(r.turn).id);
    if (id) {
      this.turnStarted(turn, id);
      this.tr.userMessage(content, id, meta);
    }
    return done;
  }

  private turnStarted(turn: Turn, id: string): void {
    if (turn.id) return;
    turn.id = id;
    if (turn.interrupted) this.stopTurn(id); // Stop was pressed before Codex named the turn
  }

  private startTurn(content: unknown[]): Promise<Obj> {
    const effort = this.args.effort ?? null;
    return this.rpc.call('turn/start', {
      threadId: this.threadId,
      input: this.inputOf(content),
      effort,
      summary: 'auto',
      approvalPolicy: this.policy.approvalPolicy,
      approvalsReviewer: this.policy.approvalsReviewer,
      sandboxPolicy: sandboxPolicyFor(this.policy.sandbox),
      // Sticky in the thread, so it is always sent: a tab that left plan mode must leave it here.
      collaborationMode: {
        mode: this.policy.plan ? 'plan' : 'default',
        settings: { model: this.model, reasoning_effort: effort, developer_instructions: null },
      },
    });
  }

  private isCompact(content: unknown[]): boolean {
    return /^\/compact(\s|$)/.test(textIn(content).trim());
  }

  /** Claude content blocks → Codex input. `/skill args` becomes the skill plus its mention. */
  private inputOf(content: unknown[]): Obj[] {
    const out: Obj[] = [];
    for (const b of content) {
      const block = asObj(b);
      if (block.type === 'text') {
        let text = str(block.text);
        const m = /^\s*\/([A-Za-z0-9_:.-]+)/.exec(text);
        const skill = m && this.usableSkills().find((s) => s.name === m[1]);
        if (m && skill) {
          out.push({ type: 'skill', name: skill.name, path: skill.path });
          text = `$${skill.name}${text.slice(m[0].length)}`;
        }
        out.push({ type: 'text', text, text_elements: [] });
      } else if (block.type === 'image') {
        const src = asObj(block.source);
        if (src.type === 'base64' && src.data) {
          out.push({ type: 'image', url: `data:${str(src.media_type) || 'image/png'};base64,${str(src.data)}` });
        }
      }
    }
    return out;
  }

  // ---- from Codex ----

  private notification(method: string, params: Obj): void {
    if (method === 'account/rateLimits/updated') {
      rateLimitEvents(params.rateLimits as CodexRateLimits).forEach(writeOut);
      return;
    }
    const thread = str(params.threadId);
    if (!thread || !this.threadId) return;
    if (thread !== this.threadId) {
      // A subagent's own thread: only its text is shown, in the card that launched it. Its
      // tools, tokens and above all its `turn/completed` are not this conversation's.
      const parent = this.children.get(thread);
      if (parent && method === 'item/agentMessage/delta') this.tr.subagentText(parent, str(params.delta));
      const said = asObj(params.item);
      if (parent && method === 'item/completed' && said.type === 'agentMessage') this.tr.subagentMessage(parent, str(said.text));
      return;
    }
    const turn = this.turn;
    switch (method) {
      case 'turn/started':
        if (turn) this.turnStarted(turn, str(asObj(params.turn).id));
        return;
      case 'turn/completed': {
        const t = asObj(params.turn);
        if (!turn || (turn.id && turn.id !== str(t.id))) return;
        const status = str(t.status);
        if (status === 'interrupted') turn.interrupted = true;
        const message = str(asObj(t.error).message);
        turn.done(status === 'failed' ? readable(message || 'the turn failed') : undefined);
        return;
      }
      case 'thread/tokenUsage/updated':
        this.tr.usage(params.tokenUsage as CodexTokenUsage, !!turn?.id);
        return;
      case 'error':
        // Codex retries on its own; a final failure arrives as the turn's.
        warn(`${str(asObj(params.error).message)}${params.willRetry ? ' (retrying)' : ''}`);
        return;
      case 'warning':
      case 'guardianWarning':
        if (str(params.message)) this.tr.warning(str(params.message));
        return;
      case 'model/rerouted':
        this.tr.warning(`Codex moved this conversation to ${str(params.toModel) || 'another model'}.`);
        return;
      default:
        break;
    }
    const item = params.item as CodexItem | undefined;
    if (item?.id) {
      this.items.set(item.id, item);
      if (item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent') {
        for (const id of (item.receiverThreadIds as string[]) ?? []) this.children.set(id, item.id);
      }
      if (item.type === 'subAgentActivity' && item.kind === 'started') this.children.set(str(item.agentThreadId), item.id);
    }
    if (turn) this.tr.notification(method, params);
  }

  /** Something Codex needs the user for. */
  private request(id: number | string, method: string, p: Obj): void {
    const key = `codex_req_${id}`;
    const reason = str(p.reason) || undefined;
    const itemId = str(p.itemId);
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const decide = (decision: unknown) => this.rpc.reply(id, { decision });
        const offered = (p.availableDecisions as unknown[]) ?? ['accept', 'acceptForSession', 'decline'];
        const rule = offered.find((d) => asObj(d).acceptWithExecpolicyAmendment);
        const always = offered.includes('acceptForSession') ? 'acceptForSession' : rule;
        const net = asObj(p.networkApprovalContext);
        const command = unwrapCommand(str(p.command));
        // Codex remembers a RULE (a command prefix), not this one command: say which.
        const prefix = (asObj(asObj(rule).acceptWithExecpolicyAmendment).execpolicy_amendment as string[]) ?? [];
        const note = always === rule && prefix.length ? `"Always" allows commands starting with: ${prefix.join(' ')}` : '';
        this.ask(key, net.host ? { name: 'NetworkAccess', input: { host: net.host, command } } : { name: 'Bash', input: { command } }, {
          toolUseId: itemId,
          description: [reason, note].filter(Boolean).join('\n') || undefined,
          always: !!always,
        }, (allow, forever, r) => {
          decide(!allow ? 'decline' : forever && always ? always : 'accept');
          if (!allow) this.passFeedback(r);
        });
        return;
      }
      case 'item/fileChange/requestApproval': {
        const changes = changesOf(this.items.get(itemId) ?? { type: '', id: '' });
        if (this.policy.plan) {
          this.rpc.reply(id, { decision: 'decline' });
          return;
        }
        if (this.policy.autoAcceptEdits && !p.grantRoot && changes.length && changes.every((c) => this.inside(c))) {
          this.rpc.reply(id, { decision: 'accept' });
          return;
        }
        const tool = changes.length ? toolOfPatch(changes) : { name: 'Edit', input: { grant_root: p.grantRoot ?? null } };
        this.ask(key, tool, { toolUseId: itemId, description: reason, always: true }, (allow, forever, r) => {
          this.rpc.reply(id, { decision: !allow ? 'decline' : forever ? 'acceptForSession' : 'accept' });
          if (!allow) this.passFeedback(r);
        });
        return;
      }
      case 'item/permissions/requestApproval':
        this.ask(key, { name: 'RequestPermissions', input: { permissions: p.permissions } }, {
          toolUseId: itemId,
          description: reason,
          always: true,
        }, (allow, forever) =>
          this.rpc.reply(id, { permissions: allow ? p.permissions : {}, scope: allow && forever ? 'session' : 'turn' }));
        return;
      case 'item/tool/requestUserInput': {
        const questions = (p.questions as Obj[]) ?? [];
        this.askQuestions(key, questions.map((q) => ({
          question: str(q.question),
          header: str(q.header),
          options: ((q.options as Obj[]) ?? []).map((o) => ({ label: str(o.label), description: str(o.description) })),
        })), (texts) => {
          const answers: Obj = {};
          questions.forEach((q, i) => {
            if (texts[i]) answers[str(q.id)] = { answers: [texts[i]] };
          });
          this.rpc.reply(id, { answers });
        });
        return;
      }
      case 'mcpServer/elicitation/request':
        this.elicitation(id, key, p);
        return;
      default:
        this.rpc.refuse(id, `unsupported by the Cockpit: ${method}`);
    }
  }

  /** An MCP server asking the user: a confirmation, a link to open, or a form. */
  private elicitation(id: number | string, key: string, p: Obj): void {
    const reply = (action: string, content: Obj | null) => this.rpc.reply(id, { action, content, _meta: null });
    const props = Object.entries(asObj(asObj(p.requestedSchema).properties)).map(([k, v]) => [k, asObj(v)] as const);
    if (!props.length) {
      const input: Obj = p.mode === 'url' ? { url: str(p.url) } : asObj(p._meta);
      this.ask(key, { name: `mcp__${str(p.serverName)}`, input }, { description: str(p.message) }, (allow) =>
        reply(allow ? 'accept' : 'decline', allow ? {} : null));
      return;
    }
    this.askQuestions(key, props.map(([k, s]) => ({
      question: str(s.description) || str(s.title) || k,
      header: str(s.title) || k,
      options: (s.type === 'boolean' ? ['true', 'false'] : ((s.enum as string[]) ?? [])).map((label) => ({ label, description: '' })),
    })), (texts) => {
      if (!texts.some(Boolean)) return reply('decline', null);
      const content: Obj = {};
      props.forEach(([k, s], i) => {
        const v = texts[i];
        if (!v) return;
        content[k] = s.type === 'boolean' ? v === 'true' : s.type === 'number' || s.type === 'integer' ? Number(v) : v;
      });
      reply('accept', content);
    });
  }

  private ask(
    key: string,
    tool: { name: string; input: Obj },
    opts: { toolUseId?: string; title?: string; description?: string; always?: boolean },
    answer: Answer,
  ): void {
    this.answers.set(key, answer);
    this.tr.permission(key, tool, opts);
  }

  private askQuestions(
    key: string,
    questions: { question: string; header: string; options: { label: string; description: string }[] }[],
    answer: (texts: string[]) => void,
  ): void {
    this.ask(key, { name: 'AskUserQuestion', input: { questions } }, {}, (_allow, _always, r) => {
      // Keyed by the question's text, as the Claude tool defines it.
      const given = asObj(asObj(r.updatedInput).answers);
      answer(questions.map((q) => str(given[q.question])));
    });
  }

  private approvePlan(plan: string): Promise<{ approved: boolean; feedback?: string }> {
    return new Promise((resolve) => {
      this.ask(`codex_plan_${randomUUID()}`, { name: 'ExitPlanMode', input: { plan } }, {}, (allow, _always, r) =>
        resolve({ approved: allow, feedback: feedbackOf(r) }));
    });
  }

  /** Codex's denial carries no text: what the user typed goes in as a message to the turn. */
  private passFeedback(r: Obj): void {
    const text = feedbackOf(r);
    const turnId = this.turn?.id;
    if (!text || !turnId || this.turn?.interrupted) return;
    this.rpc
      .call('turn/steer', { threadId: this.threadId, expectedTurnId: turnId, input: [{ type: 'text', text, text_elements: [] }] })
      .catch((e: Error) => warn(`feedback not delivered: ${e.message}`));
  }

  /** Whether a change stays in the workspace (what "accept edits" covers). */
  private inside(c: { path: string; kind: { move_path?: string | null } }): boolean {
    return [c.path, c.kind.move_path].every((p) => {
      if (!p) return true;
      const rel = path.relative(this.args.cwd, path.resolve(this.args.cwd, p));
      return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    });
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

// ---- --query: what the hosts' panels show about Codex ----

/** Usable context window per model, from the catalogue Codex caches (`model/list` omits it). */
function contextWindows() {
  const out = new Map<string, { contextTokens: number; maxContextTokens?: number }>();
  try {
    const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const cache = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8')) as { models?: Obj[] };
    for (const m of cache.models ?? []) {
      const pct = typeof m.effective_context_window_percent === 'number' ? m.effective_context_window_percent : 100;
      if (typeof m.context_window !== 'number') continue;
      const usable = (tokens: number) => Math.round((tokens * pct) / 100);
      out.set(str(m.slug), {
        contextTokens: usable(m.context_window),
        maxContextTokens: typeof m.max_context_window === 'number' && m.max_context_window > m.context_window
          ? usable(m.max_context_window) : undefined,
      });
    }
  } catch {
    /* no cache yet: the column stays empty until a session reports its own */
  }
  return out;
}

async function query(args: Args): Promise<Obj> {
  const rpc = new AppServer(args.codex, args.cwd);
  try {
    await rpc.initialize();
    switch (args.query) {
      case 'models': {
        const r = await rpc.call('model/list', { limit: 100 });
        const windows = contextWindows();
        return {
          models: ((r.data as Obj[]) ?? [])
            .filter((m) => !m.hidden)
            .map((m) => ({
              id: str(m.model) || str(m.id),
              label: str(m.displayName),
              efforts: ((m.supportedReasoningEfforts as Obj[]) ?? []).map((e) => str(e.reasoningEffort)),
              defaultEffort: str(m.defaultReasoningEffort),
              isDefault: m.isDefault === true,
              ...windows.get(str(m.model) || str(m.id)),
            })),
        };
      }
      case 'account':
        return await accountOf(rpc);
      case 'usage': {
        const account = await accountOf(rpc);
        try {
          return { ...account, ...bucketsOf(await rpc.call('account/rateLimits/read')) };
        } catch (e) {
          // The server's reply embeds the whole HTTP body; the first line says enough.
          return { ...account, error: (e as Error).message.split(/;|\n/)[0].slice(0, 160) };
        }
      }
      case 'mcp': {
        const r = await rpc.call('mcpServerStatus/list', {});
        return { servers: ((r.data as Obj[]) ?? []).map(mcpServerOf) };
      }
      case 'delete': {
        let deleted = 0;
        for (const threadId of args.ids) {
          await rpc.call('thread/delete', { threadId }).then(
            () => deleted++,
            (e: Error) => warn(`delete ${threadId}: ${e.message}`),
          );
        }
        return { deleted };
      }
      default:
        throw new RpcError(`unknown query: ${args.query}`);
    }
  } finally {
    rpc.close();
  }
}

async function accountOf(rpc: AppServer): Promise<Obj> {
  const r = await rpc.call('account/read', {});
  const a = asObj(r.account);
  return {
    loggedIn: !!a.type || r.requiresOpenaiAuth === false,
    authMethod: a.type === 'chatgpt' ? 'ChatGPT' : a.type === 'apiKey' ? 'API key' : str(a.type) || undefined,
    email: str(a.email) || undefined,
    orgName: str(a.workspaceName) || undefined,
    plan: str(a.planType) || undefined,
  };
}

function bucketsOf(r: Obj): Obj {
  const bucket = (w: CodexRateWindow) => ({
    usedPct: w.usedPercent / 100,
    resetsAt: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : undefined,
  });
  const windows = (l: CodexRateLimits | undefined) =>
    [l?.primary, l?.secondary].filter((w): w is CodexRateWindow => !!w && typeof w.usedPercent === 'number');
  const main = windows(r.rateLimits as CodexRateLimits);
  const mainId = (r.rateLimits as CodexRateLimits | undefined)?.limitId;
  const short = main.find(isShortWindow);
  const long = main.find((w) => !isShortWindow(w));
  const scoped = Object.entries(asObj(r.rateLimitsByLimitId))
    .filter(([id]) => id !== (mainId ?? 'codex'))
    .flatMap(([id, l]) =>
      windows(l as CodexRateLimits)
        .filter((w) => !isShortWindow(w))
        .map((w) => ({ label: (l as CodexRateLimits).limitName || id, ...bucket(w) })),
    );
  return { fiveHour: short && bucket(short), sevenDay: long && bucket(long), weeklyScoped: scoped };
}

function mcpServerOf(s: Obj): Obj {
  const tools = Object.keys(asObj(s.tools));
  const error = str(s.toolsError);
  const state = str(s.runtimeStatus);
  const status =
    error || state === 'failed'
      ? 'failed'
      : state === 'authenticationRequired' || s.authStatus === 'notLoggedIn'
        ? 'pending'
        : state === 'connected' || tools.length
          ? 'connected'
          : 'unknown';
  const url = str(s.httpUrl) || str(s.httpOrigin);
  return {
    name: str(s.name),
    status,
    connected: status === 'connected',
    target: url || undefined,
    transport: url ? 'HTTP' : undefined,
    error: error ? error.slice(0, 300) : undefined,
    tools,
  };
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
