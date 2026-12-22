// Reads the sessions Claude Code persists in ~/.claude/projects/<cwd>/<id>.jsonl.
// Lists "existing contexts" and rebuilds the history for rendering.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SessionInfo, HistoryItem } from '../../shared/protocol';
import { GUARD_TAG, SENTINEL } from './ContextGuard';

type NoticeHistory = Extract<HistoryItem, { kind: 'notice' }>;

// The guard's save request carries the run's numbers: "... is 80% full (limit 80%)".
const GUARD_SAVE = /\[Cockpit context guard\] The context window is (\d+)% full \(limit (\d+)%\)/;
const GUARD_RESUME = `${GUARD_TAG} The context was compacted.`;
const GUARD_NONCE = new RegExp(`${SENTINEL} (\\S+)\\s*$`);

/** True for a message the context guard wrote (save, retry, resume) — not something the user typed. */
function isGuardText(text: string): boolean {
  return text.trimStart().startsWith(GUARD_TAG);
}

/**
 * Encodes the cwd in Claude Code's folder format: EVERY non-alphanumeric
 * character becomes '-' (so spaces, parentheses, dots, accents — anything
 * Windows allows in a path — each collapse to a single '-', not merged). The
 * casing of the rest of the path is PRESERVED, matching the real folders the CLI
 * creates (e.g. `d:\Tootega\Source\Cockpit` -> `d--Tootega-Source-Cockpit`).
 *
 * The earlier version only handled ':' '\\' '/', so a path with a space
 * (e.g. `F:\Estudo Cobol`) pointed at a folder that never existed — sessions
 * listed empty and every live tab showed "0 msgs".
 *
 * Windows drive-letter case is ambiguous (VS Code hands the cwd as `F:\` or
 * `f:\` interchangeably), and the CLI keeps whatever case it first saw. We do
 * NOT lowercase — that would break `CrediSIS`/`Cockpit` etc. Instead the caller
 * (projectsDir) tolerates the drive-letter case when resolving the folder.
 */
export function encodeCwd(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

function projectsDir(cwd: string): string {
  const base = path.join(os.homedir(), '.claude', 'projects');
  const encoded = encodeCwd(cwd);
  const direct = path.join(base, encoded);
  // Fast path: the exact folder exists (case matched, incl. drive letter).
  if (fs.existsSync(direct)) return direct;
  // The drive letter's case is ambiguous (`F:\` vs `f:\`): the CLI may have
  // created the folder with the other case. Fall back to a case-insensitive
  // match against what is actually on disk before giving up.
  try {
    const hit = fs
      .readdirSync(base)
      .find((name) => name.toLowerCase() === encoded.toLowerCase());
    if (hit) return path.join(base, hit);
  } catch {
    /* base dir missing: fall through to the encoded path */
  }
  return direct;
}

/** Removes BOM/zero-width and normalizes spaces (clean titles). */
function clean(s: string): string {
  return s.replace(/[​-‍﻿]/g, '').replace(/\s+/g, ' ').trim();
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b: any) => b.text)
      .join('');
  }
  return '';
}

function isMetaUserText(text: string): boolean {
  const t = clean(text);
  if (!t) return true;
  // skips command wrappers / system-reminders / background task
  // notifications (injected by the CLI itself) persisted in the transcript — they aren't
  // user messages and shouldn't become a "Hermes" bubble with raw XML.
  return (
    t.startsWith('<command-') ||
    t.startsWith('<local-command') ||
    t.startsWith('<system-reminder') ||
    t.startsWith('<task-notification')
  );
}

/**
 * Lists the cwd's sessions, most recent first (default limit 50).
 *
 * Here and below, `dir` defaults to Claude's folder for the cwd; the Codex tabs pass their own (codexTranscriptDir). Both hold the same
 * transcript shape, so one reader serves the two agents.
 */
export function listSessions(cwd: string, limit = 50, dir = projectsDir(cwd)): SessionInfo[] {
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return [];
  }

  const out: SessionInfo[] = [];
  for (const file of files) {
    const full = path.join(dir, file);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    const id = file.replace(/\.jsonl$/, '');
    const s = summarize(full);
    const birth = stat.birthtimeMs && stat.birthtimeMs > 0 ? stat.birthtime : undefined;
    out.push({
      id,
      title: s.title,
      updatedAt: stat.mtime.toISOString(),
      messageCount: s.count,
      createdAt: birth ? birth.toISOString() : undefined,
      sizeBytes: stat.size,
      userCount: s.userCount,
      assistantCount: s.assistantCount,
      toolCount: s.toolCount,
      model: s.model,
    });
  }

  out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  return out.slice(0, limit);
}

/** The most recent session (by mtime) in the cwd, without reading the content. */
export function latestSession(cwd: string, dir = projectsDir(cwd)): { id: string; m: number } | undefined {
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return undefined;
  }
  let best: { id: string; m: number } | undefined;
  for (const f of files) {
    try {
      const st = fs.statSync(path.join(dir, f));
      if (!best || st.mtimeMs > best.m) best = { id: f.replace(/\.jsonl$/, ''), m: st.mtimeMs };
    } catch {
      /* ignored */
    }
  }
  return best;
}

/** Deletes a session's transcript. Returns true when removed. Irreversible. */
export function deleteSession(cwd: string, sessionId: string, dir = projectsDir(cwd)): boolean {
  const file = path.join(dir, `${sessionId}.jsonl`);
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Rewinds the transcript: keeps only the lines BEFORE the one whose `uuid` matches
 * `uuid`, dropping the target prompt and everything after it. Writes atomically
 * (tmp + rename). Returns true when it cut. Irreversible.
 *
 * A Codex transcript is only a copy: the conversation Codex resumes is its own. The cut leaves a
 * `codex_rewind` line naming the turn, and the bridge drops it from Codex on the next resume.
 */
export function truncateTranscriptAt(
  cwd: string,
  sessionId: string,
  uuid: string,
  dir = projectsDir(cwd),
): boolean {
  const file = path.join(dir, `${sessionId}.jsonl`);
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  const lines = content.split('\n');
  let cut = -1;
  let turnId: string | undefined;
  // First line of each Codex turn: a message steered into a running turn goes with all of it.
  const turnStart = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln.trim()) continue;
    try {
      const o = JSON.parse(ln);
      const turn = typeof o.codexTurnId === 'string' && o.type === 'user' ? o.codexTurnId : undefined;
      if (turn && !turnStart.has(turn)) turnStart.set(turn, i);
      if (o.uuid === uuid) {
        turnId = turn;
        cut = turn ? turnStart.get(turn)! : i;
        break;
      }
    } catch {
      /* invalid line: ignored */
    }
  }
  if (cut < 0) return false;
  let kept = lines.slice(0, cut).join('\n').replace(/\n*$/, '\n');
  if (turnId) kept += JSON.stringify({ type: 'system', subtype: 'codex_rewind', codexTurnId: turnId }) + '\n';
  try {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, kept);
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/** Deletes every transcript (.jsonl) in the cwd. Returns how many were removed. Irreversible. */
export function deleteAllSessions(cwd: string, dir = projectsDir(cwd)): number {
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return 0;
  }
  let removed = 0;
  for (const f of files) {
    try {
      fs.unlinkSync(path.join(dir, f));
      removed++;
    } catch {
      /* ignores locked/already removed files */
    }
  }
  return removed;
}

/**
 * Title and message count. Prefers the AI-generated title (`ai-title`, the most
 * recent wins) — the same one the /resume picker shows; falls back to the first user
 * message when the session is too short to have a title.
 */
interface Summary {
  title: string;
  count: number;
  userCount: number;
  assistantCount: number;
  toolCount: number;
  model?: string;
}

function summarize(file: string): Summary {
  let aiTitle = '';
  let firstUser = '';
  let count = 0;
  let userCount = 0;
  let assistantCount = 0;
  let toolCount = 0;
  let model: string | undefined;
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return { title: '', count: 0, userCount: 0, assistantCount: 0, toolCount: 0 };
  }
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.type === 'ai-title' && typeof o.aiTitle === 'string' && clean(o.aiTitle)) {
      aiTitle = clean(o.aiTitle); // the last one wins
    } else if (o.type === 'user' || o.type === 'assistant') {
      if (!o.isMeta) count++;
      if (o.type === 'user' && !o.isMeta) {
        userCount++;
        if (!firstUser) {
          const text = textOfContent(o.message?.content);
          if (!isMetaUserText(text) && !isGuardText(text) && !o.isCompactSummary) firstUser = clean(text);
        }
      } else if (o.type === 'assistant') {
        assistantCount++;
        if (typeof o.message?.model === 'string') model = o.message.model;
        const c = o.message?.content;
        if (Array.isArray(c)) {
          for (const b of c) if (b?.type === 'tool_use') toolCount++;
        }
      }
    } else if (o.type === 'system' && o.subtype === 'init' && typeof o.model === 'string') {
      model = o.model;
    }
  }
  // Web-style title: prefers the `ai-title` generated by the CLI (same as the /resume
  // picker); without it, uses the first user prompt TRUNCATED — a raw prompt can
  // be a whole paragraph and doesn't work as a session label.
  const title = aiTitle || truncateTitle(firstUser);
  return { title, count, userCount, assistantCount, toolCount, model };
}

/** Cuts the fallback at the first sentence/line break and caps it at ~60 chars. */
function truncateTitle(s: string, max = 60): string {
  const t = clean(s);
  if (!t) return '';
  const head = t.split(/(?<=[.!?])\s|\n/)[0] ?? t;
  const base = head.length <= max ? head : t;
  return base.length <= max ? base : base.slice(0, max).replace(/\s+\S*$/, '') + '…';
}

/** Rebuilds the transcript items to render the history when resuming. */
export function loadTranscript(cwd: string, sessionId: string, dir = projectsDir(cwd)): HistoryItem[] {
  const file = path.join(dir, `${sessionId}.jsonl`);
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return parseTranscript(content);
}

/** The transcript's JSONL turned into history items (pure: no I/O, unit-testable). */
export function parseTranscript(content: string): HistoryItem[] {
  const items: HistoryItem[] = [];
  const toolIndex = new Map<string, Extract<HistoryItem, { kind: 'tool' }>>();
  const assistantIndex = new Map<string, Extract<HistoryItem, { kind: 'assistant' }>>();

  // Context-guard banners, rebuilt the way the live session drew them: the save request opens
  // a run (its banner), the compaction boundary completes it, the resume request marks the
  // task as resumed. A run with no compaction after it stopped without one.
  let run: NoticeHistory | undefined;
  const settleRun = () => {
    if (run?.guard && (run.guard.phase === 'saving' || run.guard.phase === 'retrying')) {
      run.guard = { ...run.guard, phase: 'failed', reason: 'no-compaction' };
    }
    run = undefined;
  };
  // Each run's save request carries its own nonce; it dedupes a request recorded twice.
  const runNonces = new Set<string>();
  const openRun = (text: string, o: any): boolean => {
    const m = GUARD_SAVE.exec(text);
    if (!m) return false;
    const nonce = GUARD_NONCE.exec(text)?.[1];
    if (nonce) {
      if (runNonces.has(nonce)) return true;
      runNonces.add(nonce);
    }
    settleRun();
    run = {
      kind: 'notice',
      id: `guard:h:${o.uuid ?? rid()}`,
      text: '',
      topic: 'context_guard',
      ts: tsOf(o),
      guard: { phase: 'saving', pct: Number(m[1]), threshold: Number(m[2]) },
    };
    items.push(run);
    return true;
  };
  // Save → opens a run; resume → marks the completed run as resumed; retry → nothing to draw.
  const guardMessage = (text: string, o: any) => {
    if (openRun(text, o)) return;
    if (text.startsWith(GUARD_RESUME) && run?.guard?.phase === 'done') {
      run.guard = { ...run.guard, resumed: true };
      run = undefined;
    }
  };
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.isMeta) continue;

    // Compaction boundary: the S11 banner, with the same numbers the live event carried.
    if (o.type === 'system' && o.subtype === 'compact_boundary') {
      const meta = o.compactMetadata ?? o.compact_metadata ?? {};
      const pre = num(meta.preTokens ?? meta.pre_tokens);
      const post = num(meta.postTokens ?? meta.post_tokens);
      items.push({
        kind: 'notice',
        id: `compact:h:${o.uuid ?? rid()}`,
        text: '',
        topic: 'compact_boundary',
        ts: tsOf(o),
        compaction: {
          pre,
          post,
          trigger: typeof meta.trigger === 'string' ? meta.trigger : undefined,
          durationMs: num(meta.durationMs ?? meta.duration_ms),
        },
      });
      if (run?.guard) run.guard = { ...run.guard, phase: 'done', pre, post };
      continue;
    }

    // The summary the CLI writes after compacting is context for the model, not a prompt.
    if (o.isCompactSummary) continue;

    // A message written while a turn runs is delivered inside it and recorded as a queued
    // command — the only trace a mid-turn save request leaves. Matched on that record, never
    // on free text: a tool result can quote the guard's wording without being the guard.
    if (o.type === 'attachment' && o.attachment?.type === 'queued_command') {
      const text = textOfContent(o.attachment.prompt).trim();
      if (isGuardText(text)) guardMessage(text, o);
      continue;
    }

    if (o.type === 'user' && o.message) {
      const c = o.message.content;
      if (Array.isArray(c)) {
        for (const b of c) {
          if (b?.type === 'tool_result') {
            const tool = toolIndex.get(b.tool_use_id);
            if (tool) {
              tool.result = b.content;
              tool.isError = b.is_error;
            }
          }
        }
      }
      // The guard's own messages are not prompts: they become (or update) its banner.
      const guardText = textOfContent(c).trim();
      if (isGuardText(guardText)) {
        guardMessage(guardText, o);
        continue;
      }
      const imgs: string[] = [];
      if (Array.isArray(c)) {
        for (const b of c) {
          if (b?.type === 'image' && b.source?.type === 'base64' && b.source.data) {
            imgs.push(`data:${b.source.media_type || 'image/png'};base64,${b.source.data}`);
          }
        }
      }
      // The user body preserves line breaks (clean() is only for titles).
      const text = textOfContent(c)
        .replace(/[​-‍﻿]/g, '')
        .trim();
      if ((text && !isMetaUserText(text)) || imgs.length) {
        items.push({
          kind: 'user',
          id: o.uuid ?? rid(),
          text: !isMetaUserText(text) ? text : '',
          images: imgs.length ? imgs : undefined,
          ts: tsOf(o),
        });
      }
    } else if (o.type === 'assistant' && o.message) {
      const id = o.message.id ?? o.uuid ?? rid();
      const blocks: any[] = Array.isArray(o.message.content) ? o.message.content : [];
      let item = assistantIndex.get(id);
      const ensure = () => {
        if (!item) {
          item = { kind: 'assistant', id, text: '', thinking: '' };
          assistantIndex.set(id, item);
          items.push(item);
        }
        return item;
      };
      for (const b of blocks) {
        if (b?.type === 'text') {
          ensure().text += b.text ?? '';
        } else if (b?.type === 'thinking') {
          ensure().thinking += b.thinking ?? '';
        } else if (b?.type === 'tool_use') {
          if (!toolIndex.has(b.id)) {
            const tool: Extract<HistoryItem, { kind: 'tool' }> = {
              kind: 'tool',
              id: b.id,
              name: b.name,
              input: b.input,
              ts: tsOf(o),
            };
            toolIndex.set(b.id, tool);
            items.push(tool);
          }
        }
      }
    }
  }
  settleRun();
  return items;
}

let seq = 0;
function rid(): string {
  return `h_${seq++}`;
}

/** Epoch ms from the transcript line's `timestamp` field (ISO), when present. */
function tsOf(o: any): number | undefined {
  const t = o?.timestamp;
  if (typeof t !== 'string') return undefined;
  const n = Date.parse(t);
  return Number.isNaN(n) ? undefined : n;
}
