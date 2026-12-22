// Turns the Codex CLI's app-server traffic into the Claude Code stream-json events the
// Cockpit already renders (the shapes in shared/events.ts).
//
// Why a translator and not a second renderer: the UI is a presentation layer over ONE process
// contract. Codex does not speak it — its rich bidirectional channel is `codex app-server`
// (JSON-RPC over stdio) — so this file makes it look as if it did. The hosts spawn a different
// process and the webview changes nothing.
//
// Pure on purpose: no I/O, no process. `bridge.ts` owns the pipes and calls in here. The shapes
// were captured from codex-cli 0.179.0 (`codex app-server generate-ts` + a live run).
import type { Usage } from '../events';

export type Emit = (event: Record<string, unknown>) => void;
type Obj = Record<string, unknown>;

// ---- app-server payloads (only the fields read here) ----

export interface CodexItem {
  type: string;
  id: string;
  [k: string]: unknown;
}

export interface CodexFileChange {
  path: string;
  kind: { type: 'add' | 'delete' | 'update' | string; move_path?: string | null };
  diff: string;
}

export interface CodexTokenBreakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens?: number;
  outputTokens: number;
}

export interface CodexTokenUsage {
  total: CodexTokenBreakdown;
  last: CodexTokenBreakdown;
  modelContextWindow?: number | null;
}

export interface CodexRateWindow {
  usedPercent: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

export interface CodexRateLimits {
  limitId?: string | null;
  limitName?: string | null;
  primary?: CodexRateWindow | null;
  secondary?: CodexRateWindow | null;
  rateLimitReachedType?: string | null;
}

/** A tool as the Cockpit draws it: the Claude name picks the card, the input fills it. */
export interface ToolView {
  name: string;
  input: Obj;
}

// ---- permission mode ----

export interface CodexPolicy {
  approvalPolicy: 'untrusted' | 'on-request' | 'never';
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  approvalsReviewer: 'user' | 'auto_review';
  plan: boolean;
  /** Edits inside the workspace are accepted by the bridge without asking. */
  autoAcceptEdits: boolean;
}

/**
 * The Cockpit's permission dropdown (Claude names) in Codex terms.
 *
 * `untrusted` is what "ask" means here: `on-request` lets the MODEL decide when to ask, which
 * is not what the default mode promises. Plan keeps asking rather than using `never`, because
 * where Codex has no sandbox (Windows without its setup) `never` rejects every command, reads
 * included, and there would be nothing to plan from.
 */
export function codexPolicyFor(mode: string | undefined): CodexPolicy {
  const base: CodexPolicy = {
    approvalPolicy: 'untrusted',
    sandbox: 'workspace-write',
    approvalsReviewer: 'user',
    plan: false,
    autoAcceptEdits: false,
  };
  switch (mode) {
    case 'acceptEdits':
      return { ...base, autoAcceptEdits: true };
    case 'plan':
      return { ...base, sandbox: 'read-only', plan: true };
    case 'auto':
      return { ...base, approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' };
    case 'dontAsk':
      return { ...base, approvalPolicy: 'never', sandbox: 'read-only' };
    case 'bypassPermissions':
      return { ...base, approvalPolicy: 'never', sandbox: 'danger-full-access' };
    default:
      return base;
  }
}

/** The per-turn form of a sandbox mode (`turn/start` takes the policy object, not the name). */
export function sandboxPolicyFor(sandbox: CodexPolicy['sandbox']): Obj {
  if (sandbox === 'danger-full-access') return { type: 'dangerFullAccess' };
  if (sandbox === 'read-only') return { type: 'readOnly', networkAccess: false };
  return {
    type: 'workspaceWrite',
    writableRoots: [],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

// ---- tools ----

/**
 * The command without the shell Codex wraps it in (`"…\pwsh.exe" -Command '…'`). Shown in an
 * approval, so it must be exactly what runs: anything not recognised is returned untouched.
 */
export function unwrapCommand(command: string): string {
  const m =
    /^(?:"[^"]*?(?:pwsh|powershell|bash|zsh|sh|cmd)(?:\.exe)?"|[^\s"']*?(?:pwsh|powershell|bash|zsh|sh|cmd)(?:\.exe)?)\s+(?:-NoProfile\s+)?(?:-Command|-lc|-c|\/c)\s+([\s\S]+)$/i.exec(
      command,
    );
  if (!m) return command;
  const arg = m[1];
  if (arg.length >= 2 && arg.startsWith("'") && arg.endsWith("'")) {
    const inner = arg.slice(1, -1).replace(/'"'"'/g, "\u0000").replace(/'\\''/g, "\u0000");
    return inner.includes("'") ? command : inner.replace(/\u0000/g, "'");
  }
  if (arg.length >= 2 && arg.startsWith('"') && arg.endsWith('"')) {
    const inner = arg.slice(1, -1);
    if (/(?:^|[^\\])(?:\\\\)*"/.test(inner)) return command;
    return inner.replace(/\\(["\\$`])/g, '$1');
  }
  // A bare word is the whole script; several words without quotes would be a guess.
  return /\s/.test(arg.trim()) ? command : arg.trim();
}

/** Unified-diff hunks → old/new pairs. Line counts come from the header, never from the text. */
export function hunksOf(diff: string): { old_string: string; new_string: string }[] {
  const lines = diff.split('\n');
  const out: { old_string: string; new_string: string }[] = [];
  let i = 0;
  while (i < lines.length) {
    const h = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(lines[i++]);
    if (!h) continue;
    let oldLeft = h[1] === undefined ? 1 : Number(h[1]);
    let newLeft = h[2] === undefined ? 1 : Number(h[2]);
    const before: string[] = [];
    const after: string[] = [];
    while (i < lines.length && (oldLeft > 0 || newLeft > 0)) {
      const line = lines[i++];
      const text = line.slice(1);
      if (line.startsWith('-')) {
        before.push(text);
        oldLeft--;
      } else if (line.startsWith('+')) {
        after.push(text);
        newLeft--;
      } else if (!line.startsWith('\\')) {
        before.push(text);
        after.push(text);
        oldLeft--;
        newLeft--;
      }
    }
    out.push({ old_string: before.join('\n'), new_string: after.join('\n') });
  }
  return out;
}

/** One changed file as the Claude tool with a card for it. */
export function toolOfChange(c: CodexFileChange): ToolView {
  if (c.kind.type === 'add') return { name: 'Write', input: { file_path: c.path, content: c.diff } };
  if (c.kind.type === 'delete') return { name: 'Delete', input: { file_path: c.path } };
  const moved = c.kind.move_path ? { move_to: c.kind.move_path } : {};
  const edits = hunksOf(c.diff);
  if (edits.length === 1) return { name: 'Edit', input: { file_path: c.path, ...edits[0], ...moved } };
  if (edits.length > 1) return { name: 'MultiEdit', input: { file_path: c.path, edits, ...moved } };
  return { name: 'Edit', input: { file_path: c.path, ...moved } };
}

/** A whole patch in ONE view, for the approval: every file must be on screen before "Allow". */
export function toolOfPatch(changes: CodexFileChange[]): ToolView {
  if (changes.length === 1) return toolOfChange(changes[0]);
  const edits: { old_string: string; new_string: string }[] = [];
  for (const c of changes) {
    const head = `*** ${c.kind.type}: ${c.path}${c.kind.move_path ? ` -> ${c.kind.move_path}` : ''}\n`;
    if (c.kind.type === 'add') edits.push({ old_string: head, new_string: head + c.diff });
    else if (c.kind.type === 'delete') edits.push({ old_string: head + c.diff, new_string: head });
    else {
      const hunks = hunksOf(c.diff);
      if (!hunks.length) edits.push({ old_string: head, new_string: head });
      for (const h of hunks) edits.push({ old_string: head + h.old_string, new_string: head + h.new_string });
    }
  }
  return { name: 'MultiEdit', input: { file_path: changes.map((c) => c.path).join(', '), edits } };
}

/** The tool cards of an item. Empty = the item is not a tool. A patch gives one per file. */
export function toolsOfItem(item: CodexItem): ToolView[] {
  switch (item.type) {
    case 'commandExecution':
      return [{ name: 'Bash', input: { command: unwrapCommand(str(item.command)) } }];
    case 'fileChange':
      return changesOf(item).map(toolOfChange);
    case 'mcpToolCall':
      return [{ name: `mcp__${str(item.server)}__${str(item.tool)}`, input: asObj(item.arguments) }];
    case 'dynamicToolCall':
      return [{ name: str(item.tool) || 'Tool', input: asObj(item.arguments) }];
    case 'webSearch':
      return [{ name: 'WebSearch', input: { query: str(item.query) } }];
    case 'imageView':
      return [{ name: 'Read', input: { file_path: str(item.path) } }];
    case 'imageGeneration':
      return [{ name: 'ImageGeneration', input: {} }];
    // The two multi-agent runtimes announce a launch differently; which one a thread gets is the
    // model's. The newer one does not say what the agent was asked, only its name.
    case 'subAgentActivity':
      return item.kind === 'started'
        ? [{ name: 'Task', input: { description: str(item.agentPath), subagent_type: str(item.model) || 'codex' } }]
        : [];
    case 'collabAgentToolCall': {
      const prompt = str(item.prompt);
      if (item.tool === 'spawnAgent') {
        return [
          {
            name: 'Task',
            input: { description: prompt.split('\n')[0].slice(0, 80), prompt, subagent_type: str(item.model) || 'codex' },
          },
        ];
      }
      return [{ name: `Agent:${str(item.tool)}`, input: prompt ? { prompt } : {} }];
    }
    default:
      return [];
  }
}

export function changesOf(item: CodexItem): CodexFileChange[] {
  return Array.isArray(item.changes) ? (item.changes as CodexFileChange[]) : [];
}

/** What a finished item returned, for its card. */
export function resultOfItem(item: CodexItem): { text: string; isError: boolean } {
  const status = str(item.status);
  if (status === 'declined') return { text: 'Declined.', isError: true };
  switch (item.type) {
    case 'commandExecution': {
      const out = str(item.aggregatedOutput).replace(/\r\n/g, '\n').replace(/\n+$/, '');
      const code = typeof item.exitCode === 'number' ? item.exitCode : undefined;
      const failed = status === 'failed' || (code !== undefined && code !== 0);
      const tail = failed && code !== undefined ? `${out ? '\n' : ''}Exit code ${code}` : '';
      return { text: out + tail || '(no output)', isError: failed };
    }
    case 'mcpToolCall': {
      const err = item.error as { message?: string } | null | undefined;
      if (err?.message) return { text: err.message, isError: true };
      const content = (item.result as { content?: unknown } | null | undefined)?.content;
      return { text: textOf(content) || 'Done', isError: status === 'failed' };
    }
    case 'dynamicToolCall':
      return { text: textOf(item.contentItems) || 'Done', isError: item.success === false || status === 'failed' };
    case 'collabAgentToolCall': {
      const states = Object.values(asObj(item.agentsStates)) as { status?: string; message?: string | null }[];
      const text = states.map((s) => s?.message || s?.status || '').filter(Boolean).join('\n');
      return { text: text || 'Done', isError: status === 'failed' };
    }
    default:
      return { text: status === 'failed' ? 'Failed' : 'Done', isError: status === 'failed' };
  }
}

/** Codex account limits → the CLI's `rate_limit_event`, one per window. */
export function rateLimitEvents(limits: CodexRateLimits | null | undefined): Obj[] {
  // Only the main bucket: the extra ones (per-model quotas) have no meter in the status bar.
  if (!limits || (limits.limitId && limits.limitId !== 'codex')) return [];
  const out: Obj[] = [];
  for (const w of [limits.primary, limits.secondary]) {
    if (!w || typeof w.usedPercent !== 'number') continue;
    out.push({
      type: 'rate_limit_event',
      rate_limit_info: {
        rateLimitType: isShortWindow(w) ? 'five_hour' : 'seven_day',
        utilization: w.usedPercent / 100,
        resetsAt: w.resetsAt ?? undefined,
        status: w.usedPercent >= 100 ? 'rejected' : w.usedPercent >= 80 ? 'allowed_warning' : 'allowed',
      },
    });
  }
  return out;
}

/** The session window (5h) as opposed to the weekly one. */
export function isShortWindow(w: CodexRateWindow): boolean {
  return (w.windowDurationMins ?? 300) <= 24 * 60;
}

// ---- the stream ----

interface OpenMessage {
  id: string;
  /** Codex item each streamed block belongs to. */
  blocks: Map<string, { index: number; kind: 'text' | 'thinking'; text: string }>;
}

interface ToolState {
  ids: string[];
  resolved: boolean;
}

export interface InitInfo {
  sessionId: string;
  cwd: string;
  model?: string;
  permissionMode?: string;
  commands?: string[];
  skills?: string[];
}

export class CodexTranslator {
  sessionId = '';
  model = 'codex';
  /** Plan proposed in the current turn (plan mode). */
  plan: string | undefined;

  private seq = 0;
  private open: OpenMessage | null = null;
  private tools = new Map<string, ToolState>();
  /** Subagent thread → the card that launched it, and what each card's agent last said. */
  private agents = new Map<string, string>();
  private agentAnswers = new Map<string, string>();
  private lastText = '';
  private turnStart = 0;
  private calls = 0;
  private turnUsage = { input: 0, cached: 0, write: 0, output: 0 };
  private seenTotal = 0;
  private contextTokens = 0;
  private contextWindow = 0;
  private compactPre = 0;
  private compactPost: number | undefined;
  private compactStart = 0;
  private compacting = false;

  /**
   * @param emit  receives each stream-json event, in order.
   * @param record  receives what belongs in the transcript: the conversation, not the
   *   streaming deltas nor the usage-only bookkeeping.
   * @param uniq  makes ids unique across processes that write the same transcript.
   */
  constructor(
    private emit: Emit,
    private record: Emit = () => undefined,
    private uniq: string = Date.now().toString(36),
  ) {}

  /** `system/init`: what the Cockpit needs to call a session live. */
  init(info: InitInfo): void {
    this.sessionId = info.sessionId;
    if (info.model) this.model = info.model;
    this.both({
      type: 'system',
      subtype: 'init',
      session_id: info.sessionId,
      cwd: info.cwd,
      model: this.model,
      permissionMode: info.permissionMode ?? 'default',
      slash_commands: info.commands ?? [],
      skills: info.skills ?? [],
    });
  }

  /** A warning for the chat (the host shows `system` events with a `warning` as notices). */
  warning(text: string): void {
    this.emit({ type: 'system', subtype: 'codex_warning', session_id: this.sessionId, warning: text });
  }

  /**
   * The user's message, for the transcript (the host already shows it live).
   * `meta`: sent on the user's behalf, not a prompt of theirs — the reader skips it.
   */
  userMessage(content: unknown[], turnId: string, meta = false): void {
    this.record({ type: 'user', session_id: this.sessionId, codexTurnId: turnId, isMeta: meta || undefined, message: { role: 'user', content } });
  }

  beginTurn(): void {
    this.turnStart = Date.now();
    this.calls = 0;
    this.lastText = '';
    this.turnUsage = { input: 0, cached: 0, write: 0, output: 0 };
    this.plan = undefined;
  }

  /** One notification of the main thread. */
  notification(method: string, params: Obj): void {
    switch (method) {
      case 'item/started':
        this.itemStarted(params.item as CodexItem);
        break;
      case 'item/completed':
        this.itemCompleted(params.item as CodexItem);
        break;
      case 'item/agentMessage/delta':
        this.delta(str(params.itemId), 'text', str(params.delta));
        break;
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        this.delta(str(params.itemId), 'thinking', str(params.delta));
        break;
      case 'item/reasoning/summaryPartAdded':
        if (this.open?.blocks.get(str(params.itemId))?.text) this.delta(str(params.itemId), 'thinking', '\n\n');
        break;
      case 'turn/plan/updated':
        this.todos(params.plan);
        break;
      case 'thread/tokenUsage/updated':
        this.usage(params.tokenUsage as CodexTokenUsage, true);
        break;
      // Everything else is Codex bookkeeping, or a duplicate of what the items already say.
      default:
        break;
    }
  }

  /**
   * Text of a subagent's thread, shown inside the card of the call that spawned it — the same
   * event the Claude CLI sends with `--forward-subagent-text`.
   */
  subagentText(parentToolId: string, text: string): void {
    this.emit({
      type: 'stream_event',
      session_id: this.sessionId,
      parent_tool_use_id: parentToolId,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    });
  }

  /** A subagent's whole message: the last one is what its card ends up returning. */
  subagentMessage(parentToolId: string, text: string): void {
    if (text) this.agentAnswers.set(parentToolId, text);
  }

  /** A subagent finished: seals the card that launched it. */
  private agentEnded(parentToolId: string | undefined, interrupted: boolean): void {
    const st = parentToolId ? this.tools.get(parentToolId) : undefined;
    if (!st || st.resolved) return;
    this.resolve(st, interrupted ? 'Interrupted.' : (this.agentAnswers.get(parentToolId!) ?? 'Done'), interrupted);
  }

  /**
   * Token accounting. Codex reports each API call exactly (`last`) next to the thread's running
   * `total`, so an update whose total did not move is a repeat, not a call.
   * `live` false: the state a resumed thread announces — a baseline, never this turn's spending.
   */
  usage(u: CodexTokenUsage | undefined, live: boolean): void {
    if (!u?.last || !u.total) return;
    const win = num(u.modelContextWindow);
    if (win && win !== this.contextWindow) {
      this.contextWindow = win;
      this.emit({ type: 'system', subtype: 'context_window', session_id: this.sessionId, context_window: win });
    }
    const total = num(u.total.totalTokens);
    if (!live) {
      this.seenTotal = total;
      this.contextTokens = num(u.last.totalTokens);
      return;
    }
    if (total <= this.seenTotal) {
      // After compacting, Codex re-measures the thread: no call was made (input 0), and the
      // number is the size of the condensed context.
      if (this.compacting && num(u.last.inputTokens) === 0) this.compactPost = num(u.last.totalTokens);
      return;
    }
    this.seenTotal = total;
    const input = num(u.last.inputTokens);
    const cached = Math.min(input, num(u.last.cachedInputTokens));
    const write = Math.min(input - cached, num(u.last.cacheWriteInputTokens));
    const output = num(u.last.outputTokens);
    if (!this.compacting) this.contextTokens = num(u.last.totalTokens);
    this.calls++;
    this.turnUsage.input += input - cached - write;
    this.turnUsage.cached += cached;
    this.turnUsage.write += write;
    this.turnUsage.output += output;
    const usage: Usage = {
      input_tokens: input - cached - write,
      output_tokens: output,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: write,
    };
    // An assistant event with no content: the Cockpit totals the usage of every one and reads
    // the context from the last. Not recorded — it would count as a message in the list.
    this.emit({
      type: 'assistant',
      session_id: this.sessionId,
      message: { id: this.nextId('usage'), role: 'assistant', model: this.model, content: [], usage },
    });
  }

  /** An approval or question, as the Claude `can_use_tool` the Cockpit answers. */
  permission(
    requestId: string,
    tool: ToolView,
    opts: { toolUseId?: string; title?: string; description?: string; always?: boolean } = {},
  ): void {
    this.closeMessage();
    this.emit({
      type: 'control_request',
      request_id: requestId,
      request: {
        subtype: 'can_use_tool',
        tool_name: tool.name,
        input: tool.input,
        tool_use_id: opts.toolUseId,
        display_name: opts.title,
        description: opts.description,
        permission_suggestions: opts.always ? [{ type: 'codex' }] : undefined,
      },
    });
  }

  /** Closes everything the turn left open, so no card spins. */
  settle(note: string, isError: boolean): void {
    this.closeMessage();
    for (const st of this.tools.values()) {
      if (!st.resolved) this.resolve(st, note, isError);
    }
    this.tools.clear();
    if (this.compacting) this.compactionFailed(note);
  }

  /** The turn is over: its `result`. `error` = it failed, with Codex's own text. */
  endTurn(error?: string): void {
    // A command Codex keeps running past the turn has no result yet; its card must say so.
    this.settle(error ?? 'Still running in the background.', !!error);
    this.emit({
      type: 'result',
      subtype: error ? 'error' : 'success',
      is_error: !!error,
      result: error ?? this.lastText,
      session_id: this.sessionId,
      // Codex reports no price, and Claude's table on GPT tokens would be a wrong number.
      total_cost_usd: 0,
      usage: {
        input_tokens: this.turnUsage.input,
        output_tokens: this.turnUsage.output,
        cache_read_input_tokens: this.turnUsage.cached,
        cache_creation_input_tokens: this.turnUsage.write,
      },
      num_turns: Math.max(1, this.calls),
      duration_ms: this.turnStart ? Date.now() - this.turnStart : 0,
    });
  }

  // ---- internals ----

  private itemStarted(item: CodexItem | undefined): void {
    if (!item?.id) return;
    if (item.type === 'contextCompaction') {
      this.closeMessage();
      this.compacting = true;
      this.compactPre = this.contextTokens;
      this.compactPost = undefined;
      this.compactStart = Date.now();
      this.emit({ type: 'system', subtype: 'status', session_id: this.sessionId, status: 'compacting' });
      return;
    }
    if (item.type === 'agentMessage') {
      // Opened now, not at the first delta: the host reads this as "a new API call started".
      this.block(item.id, 'text');
      return;
    }
    if (this.isReady(item)) this.announce(item);
  }

  /** A search is announced before its query is known: its card waits for the completed item. */
  private isReady(item: CodexItem): boolean {
    return item.type !== 'webSearch' || !!str(item.query);
  }

  private itemCompleted(item: CodexItem | undefined): void {
    if (!item?.id) return;
    switch (item.type) {
      case 'agentMessage':
        this.finishBlock(item.id, 'text', str(item.text));
        return;
      case 'reasoning': {
        const parts = [item.summary, item.content].find((p) => Array.isArray(p) && p.length) as string[] | undefined;
        this.finishBlock(item.id, 'thinking', (parts ?? []).join('\n\n'));
        return;
      }
      case 'plan':
        this.plan = str(item.text).trim();
        return;
      case 'contextCompaction':
        this.compacted();
        return;
      case 'subAgentActivity':
        // `started` completes at once: the card stays open until the agent itself is done.
        if (item.kind === 'started') {
          this.agents.set(str(item.agentThreadId), item.id);
          this.announce(item);
        } else if (item.kind === 'completed' || item.kind === 'interrupted') {
          this.agentEnded(this.agents.get(str(item.agentThreadId)), item.kind === 'interrupted');
        }
        return;
      default:
        break;
    }
    const st = this.announce(item);
    if (!st || st.resolved) return;
    const r = resultOfItem(item);
    this.resolve(st, r.text, r.isError);
  }

  private announce(item: CodexItem): ToolState | undefined {
    const known = this.tools.get(item.id);
    if (known) return known;
    const views = toolsOfItem(item);
    if (!views.length) return undefined;
    this.closeMessage();
    const st: ToolState = { ids: views.map((_, i) => (i ? `${item.id}#${i}` : item.id)), resolved: false };
    this.tools.set(item.id, st);
    views.forEach((v, i) => this.toolUse(st.ids[i], v));
    return st;
  }

  private toolUse(id: string, v: ToolView): void {
    this.both({
      type: 'assistant',
      session_id: this.sessionId,
      message: {
        id: this.nextId('tool'),
        role: 'assistant',
        model: this.model,
        content: [{ type: 'tool_use', id, name: v.name, input: v.input }],
      },
    });
  }

  private resolve(st: ToolState, text: string, isError: boolean): void {
    st.resolved = true;
    for (const id of st.ids) {
      this.both({
        type: 'user',
        session_id: this.sessionId,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError || undefined }],
        },
      });
    }
  }

  /** Codex's checklist → the TodoWrite card the Tasks panel already reads. */
  private todos(plan: unknown): void {
    if (!Array.isArray(plan)) return;
    this.closeMessage();
    const todos = (plan as { step?: unknown; status?: unknown }[]).map((p) => ({
      content: str(p?.step),
      activeForm: str(p?.step),
      status: p?.status === 'inProgress' ? 'in_progress' : p?.status === 'completed' ? 'completed' : 'pending',
    }));
    const id = this.nextId('plan');
    this.toolUse(id, { name: 'TodoWrite', input: { todos } });
    this.resolve({ ids: [id], resolved: false }, 'Plan updated', false);
  }

  private compacted(): void {
    const post = this.compactPost;
    this.compacting = false;
    if (post !== undefined) this.contextTokens = post;
    const meta = {
      trigger: this.manualCompaction ? 'manual' : 'auto',
      pre_tokens: this.compactPre || undefined,
      post_tokens: post,
      duration_ms: Date.now() - this.compactStart,
    };
    this.emit({ type: 'system', subtype: 'status', session_id: this.sessionId, status: null, compact_result: 'success' });
    this.both({ type: 'system', subtype: 'compact_boundary', session_id: this.sessionId, compact_metadata: meta });
  }

  /** Set by the bridge while it runs a `/compact` the user (or the guard) asked for. */
  manualCompaction = false;

  private compactionFailed(why: string): void {
    this.compacting = false;
    this.emit({ type: 'system', subtype: 'status', session_id: this.sessionId, status: null, compact_error: why });
  }

  private delta(itemId: string, kind: 'text' | 'thinking', text: string): void {
    if (!text) return;
    const b = this.block(itemId, kind);
    b.text += text;
    this.stream({
      type: 'content_block_delta',
      index: b.index,
      delta: kind === 'text' ? { type: 'text_delta', text } : { type: 'thinking_delta', thinking: text },
    });
  }

  private block(itemId: string, kind: 'text' | 'thinking') {
    if (!this.open) {
      this.open = { id: this.nextId('msg'), blocks: new Map() };
      this.stream({ type: 'message_start', message: { id: this.open.id, model: this.model } });
    }
    let b = this.open.blocks.get(itemId);
    if (!b) {
      b = { index: this.open.blocks.size, kind, text: '' };
      this.open.blocks.set(itemId, b);
      this.stream({
        type: 'content_block_start',
        index: b.index,
        content_block: kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '' },
      });
    }
    return b;
  }

  /** The item's final text: what the deltas did not bring (all of it, when there were none). */
  private finishBlock(itemId: string, kind: 'text' | 'thinking', full: string): void {
    const sent = this.open?.blocks.get(itemId)?.text ?? '';
    if (!sent) this.delta(itemId, kind, full);
    else if (full.startsWith(sent)) this.delta(itemId, kind, full.slice(sent.length));
    if (kind === 'text') this.closeMessage();
  }

  /** Ends the streamed message and emits it whole (the transcript keeps the whole one). */
  private closeMessage(): void {
    const m = this.open;
    if (!m) return;
    this.open = null;
    const content: Obj[] = [];
    for (const b of m.blocks.values()) {
      this.stream({ type: 'content_block_stop', index: b.index });
      if (!b.text) continue;
      if (b.kind === 'text') {
        this.lastText = b.text;
        content.push({ type: 'text', text: b.text });
      } else content.push({ type: 'thinking', thinking: b.text });
    }
    this.stream({ type: 'message_stop' });
    if (!content.length) return;
    this.both({
      type: 'assistant',
      session_id: this.sessionId,
      message: { id: m.id, role: 'assistant', model: this.model, content },
    });
  }

  private both(ev: Obj): void {
    this.emit(ev);
    this.record(ev);
  }

  private stream(event: Obj): void {
    this.emit({ type: 'stream_event', session_id: this.sessionId, event });
  }

  private nextId(kind: string): string {
    return `codex_${kind}_${this.uniq}_${++this.seq}`;
  }
}

// ---- helpers ----

export function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

export function asObj(v: unknown): Obj {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => {
      const o = asObj(c);
      if (typeof o.text === 'string') return o.text;
      return o.type ? `[${String(o.type)}]` : '';
    })
    .filter(Boolean)
    .join('\n');
}
