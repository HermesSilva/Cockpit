// Codex conversations on disk: same transcript shape as Claude's, in the bridge's own folder.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { deleteSession, listSessions, latestSession, loadTranscript, truncateTranscriptAt } from '../src/session/SessionStore';

const user = (uuid: string, turn: string, text: string, extra = {}) => ({
  type: 'user', uuid, codexTurnId: turn, message: { role: 'user', content: [{ type: 'text', text }] }, ...extra,
});
const say = (uuid: string, text: string) => ({
  type: 'assistant', uuid, message: { id: uuid, role: 'assistant', model: 'gpt-5.5', content: [{ type: 'text', text }] },
});

describe('conversas do Codex em disco', () => {
  let dir: string;
  const file = () => path.join(dir, 's1.jsonl');
  const lines = () => fs.readFileSync(file(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-codex-'));
    const all = [
      { type: 'system', subtype: 'init', session_id: 's1', model: 'gpt-5.5' },
      user('u1', 't1', 'primeira'),
      say('a1', 'ok'),
      user('u2', 't2', 'segunda'),
      user('u3', 't2', 'no meio do turno'),
      user('u4', 't3', 'Implement the plan.', { isMeta: true }),
      say('a2', 'feito'),
    ];
    fs.writeFileSync(file(), all.map((o) => JSON.stringify(o)).join('\n') + '\n');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('lista, acha a mais recente e repinta; o que nao foi digitado nao vira prompt', () => {
    expect(listSessions('D:/x', 50, dir)[0]).toMatchObject({ id: 's1', title: 'primeira', model: 'gpt-5.5' });
    expect(latestSession('D:/x', dir)?.id).toBe('s1');
    const prompts = loadTranscript('D:/x', 's1', dir).filter((i) => i.kind === 'user').map((i: any) => i.text);
    expect(prompts).toEqual(['primeira', 'segunda', 'no meio do turno']);
  });

  it('o rewind leva o turno inteiro e deixa a marca que a ponte aplica no Codex', () => {
    expect(truncateTranscriptAt('D:/x', 's1', 'u3', dir)).toBe(true);
    const left = lines();
    expect(left.map((o) => o.uuid ?? o.subtype)).toEqual(['init', 'u1', 'a1', 'codex_rewind']);
    expect(left.at(-1).codexTurnId).toBe('t2');
  });

  it('num transcript do Claude o corte nao deixa marca', () => {
    fs.writeFileSync(file(), [{ ...user('u1', '', 'a'), codexTurnId: undefined }, { ...user('u2', '', 'b'), codexTurnId: undefined }].map((o) => JSON.stringify(o)).join('\n'));
    expect(truncateTranscriptAt('D:/x', 's1', 'u2', dir)).toBe(true);
    expect(lines().map((o) => o.uuid)).toEqual(['u1']);
  });

  it('apaga so na pasta pedida', () => {
    expect(deleteSession('D:/x', 'nao-existe', dir)).toBe(false);
    expect(deleteSession('D:/x', 's1', dir)).toBe(true);
    expect(fs.existsSync(file())).toBe(false);
  });
});
