// Turns an ACP agent's traffic into the Claude Code stream-json events the Cockpit already
// renders (the shapes in shared/events.ts).
//
// ACP (Agent Client Protocol, JSON-RPC 2.0 over stdio) is what the Antigravity CLI (`agy acp`)
// and the GitHub Copilot CLI (`copilot --acp`) speak. Neither speaks the Cockpit's process
// contract, so this file makes them look as if they did: the hosts spawn a different process and
// the webview changes nothing. One translator for both, because the protocol is the same; what
// differs between the agents is a profile (`AGENTS`), never a branch in the hosts.
//
// Pure on purpose: no I/O, no process. `bridge.ts` owns the pipes and calls in here. The shapes
// were captured from live runs of agy 1.6.4 and copilot 1.0.129.
import type { Usage } from '../events';

export type Emit = (event: Record<string, unknown>) => void;
type Obj = Record<string, unknown>;

// ---- the agents ----

export type AgentId = 'antigravity' | 'copilot';

export interface AgentProfile {
  id: AgentId;
  /** How the agent is named in a sentence. */
  name: string;
  /** Arguments that start its ACP server. */
  serve: string[];
  /** Whether `usage.inputTokens` already contains the cached tokens. */
  inputIncludesCached: boolean;
  /** The command that signs in, as typed in a terminal (after the executable). */
  login: string;
}

export const AGENTS: Record<AgentId, AgentProfile> = {
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    serve: ['acp'],
    inputIncludesCached: false,
    login: 'login',
  },
  copilot: {
    id: 'copilot',
    name: 'Copilot',
    serve: ['--acp', '--stdio'],
    inputIncludesCached: true,
    login: 'login',
  },
};

export function agentOf(id: string | undefined): AgentProfile {
  return id === 'copilot' ? AGENTS.copilot : AGENTS.antigravity;
}

// ---- ACP payloads (only the fields read here) ----

export interface AcpToolContent {
  type: 'content' | 'diff' | 'terminal' | string;
  content?: { type?: string; text?: string };
  path?: string;
  oldText?: string | null;
  newText?: string;
}

export interface AcpToolCall {
  toolCallId: string;
  title?: string;
  kind?: string;
  status?: 'pending' | 'in_progress' | 'completed' | 'failed' | string;
  content?: AcpToolContent[];
  locations?: { path: string; line?: number }[];
  rawInput?: unknown;
  rawOutput?: unknown;
  /** Antigravity names its tool; Copilot only gives a title. */
  name?: string;
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface AcpUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface AcpPromptResponse {
  stopReason?: string;
  usage?: AcpUsage | null;
}

/** A tool as the Cockpit draws it: the Claude name picks the card, the input fills it. */
export interface ToolView {
  name: string;
  input: Obj;
}

// ---- permission mode ----

const COPILOT_MODE = 'https://agentclientprotocol.com/protocol/session-modes#';

export interface AcpPolicy {
  /** The ACP session mode to select. */
  modeId: string;
  /** Session config options to set (`session/set_config_option`). */
  config: Record<string, string>;
  /** Extra arguments for the agent's process. */
  launch: string[];
  plan: boolean;
  /** Edits inside the workspace are accepted by the bridge without asking. */
  autoAcceptEdits: boolean;
  /** Everything the agent asks permission for is refused without asking. */
  denyAll: boolean;
}

/**
 * The Cockpit's permission dropdown (Claude names) in the agent's terms.
 *
 * Antigravity has the same four modes. Copilot has no "accept edits", so the bridge answers
 * those approvals itself; and neither has a "don't ask", which is a refusal made here too.
 */
export function acpPolicyFor(agent: AgentId, mode: string | undefined): AcpPolicy {
  const copilot = agent === 'copilot';
  const base: AcpPolicy = {
    modeId: copilot ? `${COPILOT_MODE}agent` : 'default',
    config: copilot ? { allow_all: 'off' } : {},
    launch: [],
    plan: false,
    autoAcceptEdits: false,
    denyAll: false,
  };
  switch (mode) {
    case 'acceptEdits':
      return copilot ? { ...base, autoAcceptEdits: true } : { ...base, modeId: 'accept-edits' };
    case 'plan':
      return { ...base, modeId: copilot ? `${COPILOT_MODE}plan` : 'plan', plan: true };
    case 'auto':
      return copilot ? { ...base, config: { allow_all: 'auto' } } : { ...base, modeId: 'auto' };
    case 'dontAsk':
      return { ...base, denyAll: true };
    case 'bypassPermissions':
      return copilot
        ? { ...base, config: { allow_all: 'on' } }
        : { ...base, launch: ['--dangerously-skip-permissions'] };
    default:
      return base;
  }
}

// ---- tools ----

/** Antigravity writes Windows paths as `/C:/dir/file`: the card and the diff want `C:/dir/file`. */
export function normPath(p: string): string {
  return /^\/[A-Za-z]:[\\/]/.test(p) ? p.slice(1) : p;
}

function pick(o: Obj, ...keys: string[]): string {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v) return v;
  }
  return '';
}

function diffOf(call: AcpToolCall): AcpToolContent | undefined {
  return call.content?.find((c) => c.type === 'diff' && typeof c.path === 'string');
}

function fileOf(call: AcpToolCall): string {
  const raw = asObj(call.rawInput);
  return normPath(
    str(diffOf(call)?.path) || str(call.locations?.[0]?.path) || pick(raw, 'Path', 'path', 'file_path', 'TargetFile', 'AbsolutePath'),
  );
}

/**
 * The Claude tool an ACP call is shown as.
 *
 * ACP describes a call by `kind`, a title, its locations and a content list that may hold a
 * diff; the raw arguments are the agent's own and differ per agent. The name picks the card and
 * the field names are the Claude tool's (`file_path`, `command`, …), because that is what the
 * cards, the approval preview and the diff viewer read.
 */
export function toolOfCall(call: AcpToolCall): ToolView {
  const raw = asObj(call.rawInput);
  const title = str(call.title);
  const file = fileOf(call);
  const diff = diffOf(call);
  switch (call.kind) {
    case 'edit': {
      if (diff) {
        // No original text = a new file.
        if (!diff.oldText) return { name: 'Write', input: { file_path: file, content: str(diff.newText) } };
        return { name: 'Edit', input: { file_path: file, old_string: diff.oldText, new_string: str(diff.newText) } };
      }
      const content = pick(raw, 'Content', 'content', 'CodeContent');
      if (file && content) return { name: 'Write', input: { file_path: file, content } };
      // A patch still on its way (Copilot sends the text of `apply_patch` as the raw input).
      if (typeof call.rawInput === 'string') return { name: 'Edit', input: { file_path: file || patchTarget(call.rawInput), patch: call.rawInput } };
      return { name: 'Edit', input: { file_path: file, description: title } };
    }
    case 'read':
      return { name: 'Read', input: { file_path: file || title } };
    case 'execute': {
      const command = pick(raw, 'CommandLine', 'command', 'cmd') || title;
      const description = pick(raw, 'toolSummary', 'description');
      return { name: 'Bash', input: description && description !== command ? { command, description } : { command } };
    }
    case 'search': {
      const pattern = pick(raw, 'Query', 'query', 'Pattern', 'pattern') || title;
      const where = file || pick(raw, 'SearchPath', 'SearchDirectory', 'DirectoryPath');
      return { name: 'Grep', input: where ? { pattern, path: where } : { pattern } };
    }
    case 'fetch':
      return { name: 'WebFetch', input: { url: pick(raw, 'Url', 'url') || title } };
    case 'delete':
      return { name: 'Delete', input: { file_path: file || title } };
    case 'move':
      return { name: 'Move', input: { file_path: file, description: title } };
    case 'think':
      return { name: 'Think', input: { description: title } };
    default: {
      const name = str(call.name) || title || 'Tool';
      return { name, input: Object.keys(raw).length ? raw : title && title !== name ? { description: title } : {} };
    }
  }
}

function patchTarget(patch: string): string {
  return /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(patch)?.[1]?.trim() ?? '';
}

/** What a finished call returned, for its card. */
export function resultOfCall(call: AcpToolCall): { text: string; isError: boolean } {
  const failed = call.status === 'failed';
  const out: string[] = [];
  for (const c of call.content ?? []) {
    if (c.type === 'content' && typeof c.content?.text === 'string') out.push(c.content.text);
    else if (c.type === 'diff' && typeof c.path === 'string') out.push(`Updated ${normPath(c.path)}`);
  }
  let text = out.join('\n').replace(/\r\n/g, '\n').trim();
  // Each agent wraps a command's output in its own frame; the card shows the output.
  text = text
    .replace(/^Command exited with code \d+\.\s*\n+Command output:\n?/, '')
    .replace(/\n?<shellId: \d+ completed with exit code \d+>$/, '')
    .trimEnd();
  if (!text && typeof call.rawOutput === 'string') text = call.rawOutput.trim();
  const code = asObj(call.rawOutput).exit_code;
  const badExit = typeof code === 'number' && code !== 0;
  if (badExit) text += `${text ? '\n' : ''}Exit code ${code}`;
  return { text: text || (failed ? 'Failed' : call.kind === 'execute' ? '(no output)' : 'Done'), isError: failed || badExit };
}

/**
 * The plan a call writes, when the call is the agent saving its plan.
 *
 * In plan mode neither agent asks for approval: it writes the plan to a file of its own
 * (Antigravity an artifact in its `brain` folder, Copilot `plan.md` in the session's state) and
 * ends the turn. That file is the only sign that a plan is ready to be approved.
 */
export function planOfCall(call: AcpToolCall): string | undefined {
  const raw = asObj(call.rawInput);
  const file = fileOf(call).replace(/\\/g, '/');
  if (/\/antigravity-cli\/brain\/[^/]+\/[^/]*plan[^/]*\.md$/i.test(file)) {
    return pick(raw, 'Content', 'content') || str(diffOf(call)?.newText) || undefined;
  }
  if (/\/\.copilot\/session-state\/[^/]+\/plan\.md$/i.test(file)) {
    return str(diffOf(call)?.newText) || undefined;
  }
  // Copilot's other way of saving it: its artifacts tool, with the plan as an argument.
  if (raw.operation === 'write' && /(^|[\\/])plan\.md$/i.test(str(raw.path)) && str(raw.content)) return str(raw.content);
  if (typeof call.rawInput === 'string' && /\/\.copilot\/session-state\/[^/]+\/plan\.md$/i.test(patchTarget(call.rawInput).replace(/\\/g, '/'))) {
    // The patch that creates the file: its added lines are the plan.
    const lines = call.rawInput.split('\n').filter((l) => l.startsWith('+')).map((l) => l.slice(1));
    return lines.join('\n').trim() || undefined;
  }
  return undefined;
}

/** Whether a call only touches paths inside the workspace (what "accept edits" covers). */
export function editStaysIn(call: AcpToolCall, cwd: string, relative: (from: string, to: string) => string): boolean {
  if (call.kind !== 'edit') return false;
  const paths = [
    ...(call.content ?? []).filter((c) => c.type === 'diff').map((c) => str(c.path)),
    ...(call.locations ?? []).map((l) => str(l.path)),
  ].filter(Boolean);
  if (!paths.length) return false;
  return paths.every((p) => {
    const rel = relative(cwd, normPath(p));
    return !!rel && !rel.startsWith('..') && !/^[A-Za-z]:|^[\\/]/.test(rel);
  });
}

/** The ACP answer to `session/request_permission`, from the Cockpit's decision. */
export function permissionOutcome(options: AcpPermissionOption[], allow: boolean, always: boolean): Obj {
  const of = (kind: string) => options.find((o) => o.kind === kind)?.optionId;
  const id = allow
    ? ((always ? of('allow_always') : undefined) ?? of('allow_once') ?? of('allow_always'))
    : (of('reject_once') ?? of('reject_always'));
  return id ? { outcome: 'selected', optionId: id } : { outcome: 'cancelled' };
}

// ---- questions (ACP elicitation) ----

export interface Question {
  question: string;
  header: string;
  multiSelect: boolean;
  options: { label: string; description: string }[];
}

interface Field {
  key: string;
  /** The free-text companion of a choice (`q1_other`), when the agent offers one. */
  otherKey?: string;
  type: string;
  /** label → the value the agent expects for it. */
  values: Map<string, unknown>;
  question: Question;
}

function choicesOf(schema: Obj): { label: string; value: unknown; description: string }[] {
  const tagged = (schema.oneOf ?? schema.anyOf) as Obj[] | undefined;
  if (Array.isArray(tagged)) {
    return tagged.map((o) => ({ label: str(o.title) || String(o.const ?? ''), value: o.const, description: str(o.description) }));
  }
  if (Array.isArray(schema.enum)) return (schema.enum as unknown[]).map((v) => ({ label: String(v), value: v, description: '' }));
  if (schema.type === 'boolean') return [true, false].map((v) => ({ label: String(v), value: v, description: '' }));
  return [];
}

/** The form an agent asks the user to fill, as the questions of Claude's AskUserQuestion. */
export function fieldsOfSchema(schema: unknown, message: string): Field[] {
  const props = Object.entries(asObj(asObj(schema).properties)).map(([k, v]) => [k, asObj(v)] as const);
  const keys = new Set(props.map(([k]) => k));
  const fields: Field[] = [];
  for (const [key, s] of props) {
    // `q1_other` is the "Other" of `q1`: the Cockpit's question already has a free-text answer.
    if (key.endsWith('_other') && keys.has(key.slice(0, -6))) continue;
    const many = s.type === 'array';
    const choices = choicesOf(many ? asObj(s.items) : s);
    const title = str(s.title);
    const single = props.length === 1 || (props.length === 2 && keys.has(`${key}_other`));
    fields.push({
      key,
      otherKey: keys.has(`${key}_other`) ? `${key}_other` : undefined,
      type: many ? 'array' : str(s.type) || 'string',
      values: new Map(choices.map((c) => [c.label, c.value])),
      question: {
        // A lone field whose title is only a label ("Preference") is asked with the message.
        question: (single && message && title.length < 24 ? message : title) || str(s.description) || message || key,
        header: title.length <= 24 ? title : '',
        multiSelect: many,
        options: choices.map((c) => ({ label: c.label, description: c.description })),
      },
    });
  }
  return fields;
}

/** The form's content from the answers typed or picked, one text per field. */
export function contentOfAnswers(fields: Field[], texts: string[]): Obj | undefined {
  const content: Obj = {};
  fields.forEach((f, i) => {
    const text = (texts[i] ?? '').trim();
    if (!text) return;
    if (f.type === 'array') {
      content[f.key] = text.split(/,\s*/).map((t) => (f.values.has(t) ? f.values.get(t) : t));
    } else if (f.values.has(text)) content[f.key] = f.values.get(text);
    else if (f.otherKey) content[f.otherKey] = text;
    else if (f.type === 'boolean') content[f.key] = /^(true|yes|sim)$/i.test(text);
    else if (f.type === 'number' || f.type === 'integer') content[f.key] = Number(text);
    else content[f.key] = text;
  });
  return Object.keys(content).length ? content : undefined;
}

// ---- models ----

/** The reasoning levels an agent may offer, weakest first. */
export const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Antigravity's catalogue lists a model once per thinking level (`gemini-4-neon-high`); the
 * Cockpit has a Model picker and an Effort picker, so the levels are folded into each model.
 */
export function modelsOfList(text: string): Obj[] {
  const level = new RegExp(`-(${EFFORTS.join('|')})$`);
  const models = new Map<string, { id: string; label: string; efforts: string[] }>();
  for (const line of text.split('\n')) {
    const [rawId, rawLabel] = line.split('\t').map((s) => s.trim());
    if (!rawId || !rawLabel || /\s/.test(rawId)) continue;
    const effort = level.exec(rawId)?.[1];
    const id = effort ? rawId.slice(0, -effort.length - 1) : rawId;
    const m = models.get(id) ?? { id, label: rawLabel.replace(/\s*\([^)]*\)\s*$/, ''), efforts: [] };
    if (effort && !m.efforts.includes(effort)) m.efforts.push(effort);
    // A model that has no levels keeps its whole label ("Orchestrator (Neon)").
    if (!effort) m.label = rawLabel;
    models.set(id, m);
  }
  return [...models.values()].map((m) => ({ ...m, efforts: EFFORTS.filter((e) => m.efforts.includes(e)) }));
}

/**
 * Copilot publishes its catalogue as the `model` option of a session, each model with the
 * multiplier it costs in the plan — shown next to the name, since that is what the user pays in.
 * It names no effort levels per model, so the picker offers the ones its CLI accepts.
 */
export function modelsOfOption(option: unknown): Obj[] {
  const o = asObj(option);
  const current = str(o.currentValue);
  return ((o.options as Obj[]) ?? [])
    .filter((m) => str(m?.value))
    .map((m) => {
      const usage = str(asObj(asObj(m._meta).copilotUsage ? m._meta : {}).copilotUsage);
      return {
        id: str(m.value),
        label: (str(m.name) || str(m.value)) + (usage ? ` · ${usage}` : ''),
        efforts: ['low', 'medium', 'high', 'xhigh'],
        isDefault: str(m.value) === current,
      };
    });
}

// ---- account limits ----

/** One bucket of `agy usage --json`. */
export interface QuotaBucket {
  window?: string;
  remaining_fraction?: number;
  reset_time?: string;
}

/** Antigravity's quota → the CLI's `rate_limit_event`, one per window. */
export function rateLimitEvents(buckets: QuotaBucket[]): Obj[] {
  const out: Obj[] = [];
  for (const b of buckets) {
    if (typeof b.remaining_fraction !== 'number') continue;
    const used = Math.min(1, Math.max(0, 1 - b.remaining_fraction));
    const reset = b.reset_time ? Math.floor(Date.parse(b.reset_time) / 1000) : NaN;
    out.push({
      type: 'rate_limit_event',
      rate_limit_info: {
        rateLimitType: b.window === '5h' ? 'five_hour' : 'seven_day',
        utilization: used,
        resetsAt: Number.isFinite(reset) ? reset : undefined,
        status: used >= 1 ? 'rejected' : used >= 0.8 ? 'allowed_warning' : 'allowed',
      },
    });
  }
  return out;
}

/** One entry of Copilot's `account.getQuota`, keyed there by the quota's id. */
export interface CopilotQuota {
  isUnlimitedEntitlement?: boolean;
  entitlementRequests?: number;
  usedRequests?: number;
  remainingPercentage?: number;
  overage?: number;
  overageEntitlement?: number;
  overageAllowedWithExhaustedQuota?: boolean;
  resetDate?: string;
  hasQuota?: boolean;
}

/** The quota the agent spends comes first; the others are the plan's, shown after it. */
const QUOTA_ORDER = ['premium_interactions', 'chat', 'completions'];

/**
 * Copilot's quota → the plan meters of the Usage panel. Copilot counts requests over the plan's
 * billing period, which is neither of the Claude windows: each quota keeps its own id as `kind`
 * and the panel names it. One with no ceiling, or that the plan does not have, has no meter; the
 * budget for going over the main one is a meter of its own.
 */
export function planBuckets(snapshots: unknown): Obj[] {
  const all = asObj(snapshots);
  const rank = (id: string) => (QUOTA_ORDER.indexOf(id) + 1 || QUOTA_ORDER.length + 1);
  const part = (v: number) => Math.min(1, Math.max(0, v));
  const out: Obj[] = [];
  for (const id of Object.keys(all).sort((a, b) => rank(a) - rank(b))) {
    const q = all[id] as CopilotQuota;
    const limit = num(q?.entitlementRequests);
    if (!q || q.isUnlimitedEntitlement || q.hasQuota === false || limit <= 0) continue;
    const used = num(q.usedRequests);
    const resetsAt = str(q.resetDate) || undefined;
    out.push({
      kind: id,
      usedPct: part(typeof q.remainingPercentage === 'number' ? 1 - q.remainingPercentage / 100 : used / limit),
      used,
      limit,
      resetsAt,
    });
    const extra = num(q.overageEntitlement);
    if (extra > 0 && q.overageAllowedWithExhaustedQuota) {
      out.push({ kind: 'overage', usedPct: part(num(q.overage) / extra), used: num(q.overage), limit: extra, resetsAt });
    }
  }
  return out;
}

/** The plan of a Copilot account, in the word its vendor sells it by ("pro" → "GitHub Copilot Pro"). */
export function copilotPlan(user: unknown): string | undefined {
  const u = asObj(user);
  if (str(u.access_type_sku).startsWith('free_')) return 'free';
  const plan = str(u.copilot_plan);
  if (plan === 'individual') return 'pro';
  if (plan === 'individual_pro') return 'pro+';
  return plan || undefined;
}

// ---- the stream ----

interface OpenMessage {
  id: string;
  text: string;
  thinking: string;
  textIndex?: number;
  thinkingIndex?: number;
  nextIndex: number;
}

interface ToolState {
  call: AcpToolCall;
  emitted: boolean;
  resolved: boolean;
  /** The agent saving its plan: no card, the plan is shown in its approval. */
  hidden: boolean;
}

export interface InitInfo {
  sessionId: string;
  cwd: string;
  model?: string;
  permissionMode?: string;
  commands?: string[];
}

interface Split {
  input: number;
  cached: number;
  write: number;
  output: number;
}

const ZERO: Split = { input: 0, cached: 0, write: 0, output: 0 };

export class AcpTranslator {
  sessionId = '';
  model: string;
  /** Plan written in the current turn (plan mode). */
  plan: string | undefined;

  private seq = 0;
  private open: OpenMessage | null = null;
  private tools = new Map<string, ToolState>();
  private lastText = '';
  private turnStart = 0;
  private inTurn = false;
  private calls = 0;
  /** Chars streamed since the last usage update: the only handle on a call's output size. */
  private callChars = 0;
  /** What this turn already reported, and whether it came from the agent's own running usage. */
  private reported: Split = { ...ZERO };
  private exact = false;
  /** A turn may take several prompts (a plan approved, a denial explained): what was reported
   *  when the current one began, and the agent's own totals of the ones already over. */
  private base: Split = { ...ZERO };
  private turnTotal: Split = { ...ZERO };
  /** The context the previous call left: what the next one finds cached. */
  private prevUsed = 0;
  private contextTokens = 0;
  private contextWindow = 0;
  private compactPre = 0;
  private compactStart = 0;

  /**
   * @param emit  receives each stream-json event, in order.
   * @param record  receives what belongs in the transcript: the conversation, not the
   *   streaming deltas nor the usage-only bookkeeping.
   * @param uniq  makes ids unique across processes that write the same transcript.
   */
  constructor(
    private agent: AgentProfile,
    private emit: Emit,
    private record: Emit = () => undefined,
    private uniq: string = Date.now().toString(36),
  ) {
    this.model = agent.id;
  }

  /** The last thing the agent said in this turn. */
  get said(): string {
    return this.lastText;
  }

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
    });
  }

  /** A warning for the chat (the host shows `system` events with a `warning` as notices). */
  warning(text: string): void {
    this.emit({ type: 'system', subtype: 'acp_warning', session_id: this.sessionId, warning: text });
  }

  /**
   * The user's message, for the transcript (the host already shows it live).
   * `meta`: sent on the user's behalf, not a prompt of theirs — the reader skips it.
   * The turn id is what a rewind names when it cuts the transcript (`codexTurnId` is the field
   * the hosts read, whatever the agent).
   */
  userMessage(content: unknown[], turnId: string, meta = false): void {
    this.record({ type: 'user', session_id: this.sessionId, codexTurnId: turnId, isMeta: meta || undefined, message: { role: 'user', content } });
  }

  beginTurn(): void {
    this.inTurn = true;
    this.turnStart = Date.now();
    this.calls = 0;
    this.callChars = 0;
    this.lastText = '';
    this.reported = { ...ZERO };
    this.base = { ...ZERO };
    this.turnTotal = { ...ZERO };
    this.exact = false;
    this.plan = undefined;
  }

  /** One `session/update` notification (its `update` field). */
  update(u: Obj): void {
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        this.chunk('text', asObj(u.content).text);
        break;
      case 'agent_thought_chunk':
        this.chunk('thinking', asObj(u.content).text);
        break;
      case 'tool_call':
      case 'tool_call_update':
        this.toolCall(u as unknown as AcpToolCall, u.sessionUpdate === 'tool_call');
        break;
      case 'usage_update':
        this.usageUpdate(u);
        break;
      case 'plan':
        this.todos(u.entries);
        break;
      // user_message_chunk is our own prompt echoed back; modes, titles and commands are the
      // bridge's business.
      default:
        break;
    }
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
        permission_suggestions: opts.always ? [{ type: this.agent.id }] : undefined,
      },
    });
  }

  /** The card of a call the agent wants approved: announced now, so the two stay together. */
  announce(call: AcpToolCall): ToolView {
    const st = this.track(call);
    if (!st.hidden) this.toolUse(st);
    return toolOfCall(st.call);
  }

  /** `/compact` started: the Cockpit shows its banner while the agent condenses. */
  compactStarted(): void {
    this.closeMessage();
    this.compactPre = this.contextTokens;
    this.compactStart = Date.now();
    this.emit({ type: 'system', subtype: 'status', session_id: this.sessionId, status: 'compacting' });
  }

  compactEnded(error?: string): void {
    if (error) {
      this.emit({ type: 'system', subtype: 'status', session_id: this.sessionId, status: null, compact_error: error });
      return;
    }
    const meta = {
      trigger: 'manual',
      pre_tokens: this.compactPre || undefined,
      post_tokens: this.contextTokens && this.contextTokens < this.compactPre ? this.contextTokens : undefined,
      duration_ms: Date.now() - this.compactStart,
    };
    this.emit({ type: 'system', subtype: 'status', session_id: this.sessionId, status: null, compact_result: 'success' });
    this.both({ type: 'system', subtype: 'compact_boundary', session_id: this.sessionId, compact_metadata: meta });
  }

  /** Closes everything the turn left open, so no card spins. */
  settle(note: string, isError: boolean): void {
    this.closeMessage();
    for (const st of this.tools.values()) {
      if (!st.resolved) this.resolve(st, note, isError);
    }
    this.tools.clear();
  }

  /**
   * One prompt of the turn is over: reports what is left of its usage.
   *
   * The turn's own numbers are the agent's whenever it gives them: the per-call events of an
   * agent with no running usage are estimates.
   */
  promptEnded(resp?: AcpPromptResponse): void {
    this.closeMessage();
    const mine = this.minus(this.reported, this.base);
    const total = this.splitOf(resp?.usage ?? undefined);
    if (total && this.exact) {
      // Whatever the running usage did not cover goes to the newest call.
      const rest = this.minus(total, mine);
      if (rest.input + rest.cached + rest.write + rest.output > 0) this.usageEvent(rest);
    }
    const add = total ?? mine;
    this.turnTotal = {
      input: this.turnTotal.input + add.input,
      cached: this.turnTotal.cached + add.cached,
      write: this.turnTotal.write + add.write,
      output: this.turnTotal.output + add.output,
    };
    this.base = { ...this.reported };
    this.exact = false;
  }

  /** The turn is over: its `result`. `stop` is why the last prompt ended. */
  endTurn(stop?: string, error?: string): void {
    this.settle(error ?? 'Still running in the background.', !!error);
    const turn = this.turnTotal;
    this.inTurn = false;
    const why =
      error ??
      (stop === 'max_tokens'
        ? `${this.agent.name} stopped: the context window would overflow.`
        : stop === 'max_turn_requests'
          ? `${this.agent.name} stopped: turn limit reached.`
          : stop === 'refusal'
            ? `${this.agent.name} refused to answer.`
            : undefined);
    this.emit({
      type: 'result',
      subtype: !why ? 'success' : stop === 'max_turn_requests' ? 'error_max_turns' : 'error',
      is_error: !!why,
      result: why ?? this.lastText,
      session_id: this.sessionId,
      // No agent reports a price, and Claude's table on other models' tokens would be wrong.
      total_cost_usd: 0,
      usage: {
        input_tokens: turn.input,
        output_tokens: turn.output,
        cache_read_input_tokens: turn.cached,
        cache_creation_input_tokens: turn.write,
      },
      num_turns: Math.max(1, this.calls),
      duration_ms: this.turnStart ? Date.now() - this.turnStart : 0,
    });
  }

  // ---- usage ----

  /** The agent's cumulative usage of a turn, with the cached tokens taken out of the input. */
  private splitOf(u: AcpUsage | undefined): Split | undefined {
    if (!u) return undefined;
    const cached = num(u.cachedReadTokens);
    const write = num(u.cachedWriteTokens);
    const rawIn = num(u.inputTokens);
    const input = this.agent.inputIncludesCached ? Math.max(0, rawIn - cached - write) : rawIn;
    const output = num(u.outputTokens);
    return input + cached + write + output > 0 ? { input, cached, write, output } : undefined;
  }

  private minus(a: Split, b: Split): Split {
    return {
      input: Math.max(0, a.input - b.input),
      cached: Math.max(0, a.cached - b.cached),
      write: Math.max(0, a.write - b.write),
      output: Math.max(0, a.output - b.output),
    };
  }

  /**
   * One API call finished. `used` is the context it left; the window is `size`.
   *
   * Antigravity adds the turn's running usage, so each call is the exact difference. Copilot
   * gives only `used`, and the split of a turn only when it ends. Its calls are estimated so
   * that each one adds up to the context it left, which is what the context meter reads: the
   * output from what was streamed (~4 chars per token), the cached part as what the previous
   * call already held, the rest as new input.
   */
  private usageUpdate(u: Obj): void {
    const size = num(u.size);
    if (size && size !== this.contextWindow) {
      this.contextWindow = size;
      this.emit({ type: 'system', subtype: 'context_window', session_id: this.sessionId, context_window: size });
    }
    const used = num(u.used);
    if (!used) return;
    this.contextTokens = used;
    // Announced when a session opens or resumes: a state, not a call.
    if (!this.inTurn) {
      this.prevUsed = used;
      return;
    }
    this.closeMessage();
    const running = this.splitOf(asObj(asObj(asObj(u._meta).antigravity).turnUsage) as AcpUsage);
    if (running) {
      this.exact = true;
      const delta = this.minus(running, this.minus(this.reported, this.base));
      if (delta.input + delta.cached + delta.write + delta.output > 0) this.usageEvent(delta);
    } else {
      const output = Math.min(used, Math.ceil(this.callChars / 4));
      const cached = Math.min(used - output, this.prevUsed);
      this.usageEvent({ input: used - output - cached, cached, write: 0, output });
    }
    this.callChars = 0;
    this.prevUsed = used;
  }

  /**
   * Usage of one call, as an `assistant` event with no content: the Cockpit totals the usage of
   * every one and reads the context from the last. Not recorded — it would count as a message.
   */
  private usageEvent(s: Split): void {
    this.calls++;
    this.reported.input += s.input;
    this.reported.cached += s.cached;
    this.reported.write += s.write;
    this.reported.output += s.output;
    const usage: Usage = {
      input_tokens: s.input,
      output_tokens: s.output,
      cache_read_input_tokens: s.cached,
      cache_creation_input_tokens: s.write,
    };
    this.emit({
      type: 'assistant',
      session_id: this.sessionId,
      message: { id: this.nextId('usage'), role: 'assistant', model: this.model, content: [], usage },
    });
  }

  // ---- tools ----

  private track(call: AcpToolCall): ToolState {
    const known = this.tools.get(call.toolCallId);
    if (known) {
      known.call = mergeCall(known.call, call);
    }
    const st = known ?? { call: { ...call }, emitted: false, resolved: false, hidden: false };
    if (!known) this.tools.set(call.toolCallId, st);
    const plan = st.emitted ? undefined : planOfCall(st.call);
    if (plan) {
      st.hidden = true;
      this.plan = plan;
    }
    return st;
  }

  private toolCall(call: AcpToolCall, first: boolean): void {
    if (!call?.toolCallId) return;
    if (first) this.closeMessage();
    const st = this.track(call);
    const done = call.status === 'completed' || call.status === 'failed';
    // An edit announces itself before its diff is known; the card is worth drawing once it is.
    const waits = st.call.kind === 'edit' && !done && toolOfCall(st.call).input.description !== undefined;
    if (!waits) this.toolUse(st);
    if (done) {
      const r = resultOfCall(st.call);
      this.resolve(st, r.text, r.isError);
    }
  }

  private toolUse(st: ToolState): void {
    if (st.emitted || st.hidden) return;
    st.emitted = true;
    this.closeMessage();
    this.toolUseEvent(st.call.toolCallId, toolOfCall(st.call));
  }

  private toolUseEvent(id: string, v: ToolView): void {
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
    if (st.resolved) return;
    st.resolved = true;
    if (st.hidden) return;
    this.toolUse(st);
    this.resultEvent(st.call.toolCallId, text, isError);
  }

  private resultEvent(id: string, text: string, isError: boolean): void {
    this.both({
      type: 'user',
      session_id: this.sessionId,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError || undefined }],
      },
    });
  }

  /** The agent's checklist → the TodoWrite card the Tasks panel already reads. */
  private todos(entries: unknown): void {
    if (!Array.isArray(entries)) return;
    this.closeMessage();
    const todos = (entries as { content?: unknown; status?: unknown }[])
      .filter((e) => typeof e?.content === 'string')
      .map((e) => ({
        content: e.content as string,
        activeForm: e.content as string,
        status: e.status === 'in_progress' || e.status === 'completed' ? e.status : 'pending',
      }));
    const id = this.nextId('plan');
    this.toolUseEvent(id, { name: 'TodoWrite', input: { todos } });
    this.resultEvent(id, 'Plan updated', false);
  }

  // ---- text ----

  private chunk(kind: 'text' | 'thinking', text: unknown): void {
    if (typeof text !== 'string' || !text) return;
    if (!this.open) {
      this.open = { id: this.nextId('msg'), text: '', thinking: '', nextIndex: 0 };
      this.stream({ type: 'message_start', message: { id: this.open.id, model: this.model } });
    }
    const m = this.open;
    this.callChars += text.length;
    if (kind === 'text') {
      if (m.textIndex === undefined) {
        m.textIndex = m.nextIndex++;
        this.stream({ type: 'content_block_start', index: m.textIndex, content_block: { type: 'text', text: '' } });
      }
      m.text += text;
      this.stream({ type: 'content_block_delta', index: m.textIndex, delta: { type: 'text_delta', text } });
    } else {
      if (m.thinkingIndex === undefined) {
        m.thinkingIndex = m.nextIndex++;
        this.stream({ type: 'content_block_start', index: m.thinkingIndex, content_block: { type: 'thinking', thinking: '' } });
      }
      m.thinking += text;
      this.stream({ type: 'content_block_delta', index: m.thinkingIndex, delta: { type: 'thinking_delta', thinking: text } });
    }
  }

  /** Ends the streamed message and emits it whole (the transcript keeps the whole one). */
  private closeMessage(): void {
    const m = this.open;
    if (!m) return;
    this.open = null;
    const blocks = [
      { index: m.thinkingIndex, block: { type: 'thinking', thinking: m.thinking.trim() } as Obj, text: m.thinking },
      { index: m.textIndex, block: { type: 'text', text: m.text } as Obj, text: m.text },
    ].filter((b) => b.index !== undefined);
    blocks.sort((a, b) => a.index! - b.index!);
    for (const b of blocks) this.stream({ type: 'content_block_stop', index: b.index });
    this.stream({ type: 'message_stop' });
    const content = blocks.filter((b) => b.text.trim()).map((b) => b.block);
    if (m.text.trim()) this.lastText = m.text;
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
    return `${this.agent.id}_${kind}_${this.uniq}_${++this.seq}`;
  }
}

// ---- helpers ----

/**
 * The human part of an agent's error. API failures reach ACP as an HTTP body stringified inside
 * a JSON-RPC message, sometimes twice; the sentence the user needs is the innermost `message`.
 */
export function readableError(text: string): string {
  let cur = text.trim();
  for (let depth = 0; depth < 4; depth++) {
    const start = cur.indexOf('{');
    if (start < 0) break;
    let parsed: unknown;
    try {
      parsed = JSON.parse(cur.slice(start));
    } catch {
      break;
    }
    const msg = asObj(asObj(parsed).error).message ?? asObj(parsed).message;
    if (typeof msg !== 'string' || !msg.trim()) break;
    cur = msg.trim();
  }
  return cur;
}

/** A later update only carries the fields that changed; the rest is kept. */
function mergeCall(prev: AcpToolCall, next: AcpToolCall): AcpToolCall {
  const out = { ...prev } as unknown as Obj;
  for (const [k, v] of Object.entries(next)) {
    if (v === undefined || v === null) continue;
    // An in-progress ping with an empty list must not erase the diff the pending call carried.
    if (k === 'content' && Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out as unknown as AcpToolCall;
}

export function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

export function asObj(v: unknown): Obj {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
}
