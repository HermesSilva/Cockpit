import { describe, expect, it } from 'vitest';
import { LastChoice } from '../src/session/LastChoice';

function memory() {
  const kept = new Map<string, unknown>();
  return {
    get: <T>(k: string) => kept.get(k) as T | undefined,
    // As the real one: what is read later went through JSON.
    update: async (k: string, v: unknown) => void kept.set(k, JSON.parse(JSON.stringify(v))),
  };
}

describe('LastChoice', () => {
  it('has nothing before the first pick', () => {
    expect(new LastChoice(memory()).of('claude')).toEqual({ permission: undefined });
  });

  it('survives a restart, one field at a time', () => {
    const m = memory();
    new LastChoice(m).keep('claude', { model: 'claude-opus-5-6' });
    new LastChoice(m).keep('claude', { effort: 'medium' });
    new LastChoice(m).keep('claude', { permission: 'bypassPermissions' });
    expect(new LastChoice(m).of('claude')).toEqual({ model: 'claude-opus-5-6', effort: 'medium', permission: 'bypassPermissions' });
  });

  it('keeps model and effort per agent, and the permission for all', () => {
    const c = new LastChoice(memory());
    c.keep('claude', { model: 'claude-opus-5-6', permission: 'plan' });
    c.keep('codex', { effort: 'low' });
    expect(c.of('codex')).toEqual({ effort: 'low', permission: 'plan' });
    expect(c.of('claude')).toEqual({ model: 'claude-opus-5-6', permission: 'plan' });
  });

  it('forgets only what is asked', () => {
    const c = new LastChoice(memory());
    c.keep('claude', { model: 'm', effort: 'high', permission: 'plan' });
    c.keep('claude', { effort: undefined });
    expect(c.of('claude')).toEqual({ model: 'm', permission: 'plan' });
    c.keep('claude', { permission: undefined });
    expect(c.of('claude')).toEqual({ model: 'm', permission: undefined });
  });
});
