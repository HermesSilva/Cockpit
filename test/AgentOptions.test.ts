// The options of the agent across conversations, on the real provider with an editor that does nothing.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { settings, inert } = vi.hoisted(() => {
  const settings: Record<string, unknown> = {};
  // Whatever is read from it, or called on it, is inert too.
  const inert: any = new Proxy(function () {}, {
    get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' || k === Symbol.iterator ? undefined : k === 'all' ? [] : inert),
    apply: () => inert,
    construct: () => inert,
  });
  return { settings, inert };
});

vi.mock('vscode', () => ({
  window: inert,
  commands: inert,
  Uri: inert,
  languages: inert,
  EventEmitter: inert,
  Disposable: inert,
  StatusBarAlignment: {},
  ViewColumn: { Active: -1, Beside: -2 },
  env: { language: 'en', uriScheme: 'vscode' },
  l10n: { t: (s: string) => s },
  workspace: {
    workspaceFolders: undefined,
    getConfiguration: () => ({ get: (k: string, d: unknown) => settings[k] ?? d, inspect: () => undefined }),
    onDidChangeConfiguration: () => inert,
  },
}));

import { ChatViewProvider } from '../src/panel/ChatViewProvider';

const kept = new Map<string, unknown>();
const memory: any = {
  get: (k: string, d?: unknown) => kept.get(k) ?? d,
  update: async (k: string, v: unknown) => void kept.set(k, JSON.parse(JSON.stringify(v))),
  keys: () => [...kept.keys()],
};

/** A window of the editor; the memory is the same, as after a restart. */
function open(): any {
  const p: any = new ChatViewProvider(inert, memory);
  p.openSessionPanel = (id: string) => (p.activeTab = id);
  p.sendConfig = p.sendSessions = p.reportEngineIfChanged = p.postTaskTimings = () => {};
  p.workspaceCwd = () => 'Z:/nowhere';
  return p;
}
const pick = (p: any, o: { model?: string; effort?: string; mode?: string }) => {
  if (o.model) p.onWebviewMessage({ kind: 'setModel', model: o.model });
  if (o.effort) p.onWebviewMessage({ kind: 'setEffort', effort: o.effort });
  if (o.mode) p.onWebviewMessage({ kind: 'setPermissionMode', mode: o.mode });
};
const shown = (p: any, tab = p.activeTab) => {
  const s = p.sessions.get(tab);
  return [s.model(), s.effort(), s.permission()];
};

beforeEach(() => {
  kept.clear();
  for (const k of Object.keys(settings)) delete settings[k];
});

describe('options of the agent', () => {
  it('follow the settings until something is picked', () => {
    Object.assign(settings, { effort: 'medium', permissionMode: 'bypassPermissions' });
    const p = open();
    p.newSession();
    expect(shown(p)).toEqual(['default', 'medium', 'bypassPermissions']);
  });

  it('stay as last picked, in a new conversation and after a restart', () => {
    const p = open();
    p.newSession();
    pick(p, { model: 'claude-opus-5-6', effort: 'high', mode: 'bypassPermissions' });
    p.newSession();
    expect(shown(p)).toEqual(['claude-opus-5-6', 'high', 'bypassPermissions']);
    const again = open();
    again.newSession();
    expect(shown(again)).toEqual(['claude-opus-5-6', 'high', 'bypassPermissions']);
  });

  it('are used by a request of another extension, which changes none of them', () => {
    const p = open();
    p.newSession();
    const mine = p.activeTab;
    pick(p, { model: 'claude-opus-5-6', effort: 'medium', mode: 'plan' });
    expect(p.sendPrompt({ text: 'check', context: 'wizard' })).toBe(true);
    const theirs = p.activeTab;
    expect(theirs).not.toBe(mine);
    expect(shown(p)).toEqual(['claude-opus-5-6', 'medium', 'plan']);
    expect(shown(p, mine)).toEqual(['claude-opus-5-6', 'medium', 'plan']);

    // What is picked in the conversation of the request stays in it
    pick(p, { model: 'claude-haiku-5-5', effort: 'low', mode: 'default' });
    p.onWebviewMessage({ kind: 'setEngine', engine: 'codex' });
    expect(kept.get('lastEngine')).toBeUndefined();
    p.newSession();
    expect(p.sessions.get(p.activeTab).engine()).toBe('claude');
    expect(shown(p)).toEqual(['claude-opus-5-6', 'medium', 'plan']);
  });

  it('come back with the conversation they were picked in', () => {
    const p = open();
    p.newSession();
    p.sessions.get(p.activeTab).resumeId = 'old';
    pick(p, { effort: 'high', mode: 'plan' });
    p.comboBaseline = undefined; // sent
    p.newSession();
    pick(p, { effort: 'low', mode: 'default' });
    const again = open();
    again.openSession('old');
    expect(shown(again)).toEqual(['default', 'high', 'plan']);
  });

  it('follow a default written later in the settings', () => {
    const p = open();
    p.newSession();
    pick(p, { effort: 'high', mode: 'plan' });
    settings.effort = 'low';
    p.applyDefaultsFromSettings((k: string) => k === 'effort');
    expect(shown(p)).toEqual(['default', 'low', 'plan']);
    p.newSession();
    expect(shown(p)).toEqual(['default', 'low', 'plan']);
  });
});
