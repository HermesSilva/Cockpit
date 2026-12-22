// The Codex bridge's translation, driven with payloads captured from codex-cli 0.179.0.
import { describe, it, expect } from 'vitest';
import {
  CodexTranslator,
  codexPolicyFor,
  hunksOf,
  rateLimitEvents,
  toolOfPatch,
  unwrapCommand,
  type CodexItem,
} from '../shared/codex/translator';

type Ev = Record<string, any>;

function run() {
  const out: Ev[] = [];
  const rec: Ev[] = [];
  const tr = new CodexTranslator((e) => out.push(e), (e) => rec.push(e), 'x');
  tr.init({ sessionId: 's1', cwd: 'D:/p', model: 'gpt-5.5' });
  tr.beginTurn();
  const n = (method: string, params: Ev) => tr.notification(method, params);
  const item = (phase: 'started' | 'completed', i: CodexItem) => n(`item/${phase}`, { item: i });
  const usage = (total: number, last: Ev) =>
    n('thread/tokenUsage/updated', {
      tokenUsage: { total: { totalTokens: total }, last, modelContextWindow: 258400 },
    });
  return { out, rec, tr, n, item, usage, of: (t: string) => out.filter((e) => e.type === t) };
}

const PWSH = '"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -Command ';

describe('Codex: comando mostrado na aprovacao', () => {
  it('tira o shell que o Codex poe em volta', () => {
    expect(unwrapCommand(PWSH + 'Get-ChildItem')).toBe('Get-ChildItem');
    expect(unwrapCommand(PWSH + "'Set-Content w.txt hi; Get-Content w.txt'")).toBe('Set-Content w.txt hi; Get-Content w.txt');
    expect(unwrapCommand('/bin/bash -lc "echo \\"a\\" \\$HOME"')).toBe('echo "a" $HOME');
  });

  it('na duvida mostra o comando inteiro: esconder parte dele numa aprovacao seria mentir', () => {
    for (const c of ["bash -lc 'a' ; rm -rf 'b'", 'bash -lc "a" && "b"', 'bash -c echo rm x', 'git status']) {
      expect(unwrapCommand(c)).toBe(c);
    }
  });
});

describe('Codex: patches', () => {
  it('le os hunks pela contagem do cabecalho, nao pelo texto', () => {
    // A removed line that starts with "-- " and content that looks like a header.
    const diff = '@@ -1,3 +1,3 @@\n one\n--- x\n+@@ -9 +9 @@\n three\n@@ -8 +8 @@\n-a\n+b\n';
    expect(hunksOf(diff)).toEqual([
      { old_string: 'one\n-- x\nthree', new_string: 'one\n@@ -9 +9 @@\nthree' },
      { old_string: 'a', new_string: 'b' },
    ]);
  });

  it('a aprovacao de um patch com varios arquivos mostra todos', () => {
    const v = toolOfPatch([
      { path: 'a.txt', kind: { type: 'add' }, diff: 'one\n' },
      { path: 'b.txt', kind: { type: 'delete' }, diff: 'gone\n' },
      { path: 'c.txt', kind: { type: 'update', move_path: 'd.txt' }, diff: '@@ -1 +1 @@\n-x\n+y\n' },
    ]);
    expect(v.name).toBe('MultiEdit');
    const shown = JSON.stringify(v.input);
    for (const s of ['a.txt', 'one', 'b.txt', 'gone', 'c.txt -> d.txt', 'x', 'y']) expect(shown).toContain(s);
  });
});

describe('Codex: modos de permissao', () => {
  it('so o bypass deixa de perguntar com acesso total', () => {
    for (const m of ['default', 'plan', 'acceptEdits', 'auto', 'dontAsk', undefined, 'desconhecido']) {
      expect(codexPolicyFor(m).sandbox).not.toBe('danger-full-access');
    }
    expect(codexPolicyFor('bypassPermissions')).toMatchObject({ approvalPolicy: 'never', sandbox: 'danger-full-access' });
    expect(codexPolicyFor('desconhecido')).toEqual(codexPolicyFor('default'));
    expect(codexPolicyFor('default').approvalPolicy).toBe('untrusted');
  });
});

describe('Codex: stream', () => {
  it('texto em deltas nao se repete no item final', () => {
    const r = run();
    r.item('started', { type: 'agentMessage', id: 'm1', text: '' });
    r.n('item/agentMessage/delta', { itemId: 'm1', delta: 'hello ' });
    r.item('completed', { type: 'agentMessage', id: 'm1', text: 'hello world' });
    const deltas = r.of('stream_event').map((e) => e.event.delta?.text).filter(Boolean);
    expect(deltas).toEqual(['hello ', 'world']);
    r.tr.endTurn();
    expect(r.of('result')[0]).toMatchObject({ is_error: false, result: 'hello world', total_cost_usd: 0 });
    // Recorded once, whole: that is what repaints the tab.
    expect(r.rec.filter((e) => e.type === 'assistant')).toHaveLength(1);
  });

  it('um card por arquivo do patch, todos com resultado', () => {
    const r = run();
    const changes = [
      { path: 'a.txt', kind: { type: 'add' }, diff: '1\n' },
      { path: 'b.txt', kind: { type: 'add' }, diff: '2\n' },
    ];
    r.item('started', { type: 'fileChange', id: 'c1', changes, status: 'inProgress' });
    r.item('completed', { type: 'fileChange', id: 'c1', changes, status: 'declined' });
    const uses = r.of('assistant').flatMap((e) => e.message.content).map((b: Ev) => b.id);
    const results = r.of('user').flatMap((e) => e.message.content);
    expect(uses).toEqual(['c1', 'c1#1']);
    expect(results.map((b: Ev) => [b.tool_use_id, b.is_error])).toEqual([['c1', true], ['c1#1', true]]);
  });

  it('comando com falha vira erro com o codigo de saida', () => {
    const r = run();
    const cmd = { type: 'commandExecution', id: 'c1', command: PWSH + 'x', status: 'failed', exitCode: 3, aggregatedOutput: 'boom\r\n' };
    r.item('completed', cmd);
    expect(r.of('user')[0].message.content[0]).toMatchObject({ content: 'boom\nExit code 3', is_error: true });
  });

  it('conta cada chamada uma vez: total parado e repeticao, nao gasto', () => {
    const r = run();
    const last = { totalTokens: 1050, inputTokens: 1000, cachedInputTokens: 400, cacheWriteInputTokens: 0, outputTokens: 50 };
    r.usage(1050, last);
    r.usage(1050, last);
    r.tr.endTurn();
    expect(r.of('assistant').filter((e) => e.message.usage)).toHaveLength(1);
    expect(r.of('result')[0].usage).toMatchObject({ input_tokens: 600, cache_read_input_tokens: 400, output_tokens: 50 });
  });

  it('o estado anunciado por uma thread retomada nao conta como gasto do turno', () => {
    const r = run();
    r.tr.usage({ total: { totalTokens: 9000 }, last: { totalTokens: 5000 }, modelContextWindow: 100 } as never, false);
    expect(r.of('assistant')).toHaveLength(0);
    expect(r.out.find((e) => e.subtype === 'context_window')).toMatchObject({ context_window: 100 });
  });

  it('compactacao: antes e depois medidos, que e o que a guarda de contexto confere', () => {
    const r = run();
    r.usage(9050, { totalTokens: 9050, inputTokens: 9000, cachedInputTokens: 0, outputTokens: 50 });
    r.tr.manualCompaction = true;
    r.item('started', { type: 'contextCompaction', id: 'k' });
    r.usage(9050, { totalTokens: 670, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });
    r.item('completed', { type: 'contextCompaction', id: 'k' });
    const b = r.out.find((e) => e.subtype === 'compact_boundary')!;
    expect(b.compact_metadata).toMatchObject({ trigger: 'manual', pre_tokens: 9050, post_tokens: 670 });
    expect(r.out.some((e) => e.compact_result === 'success')).toBe(true);
    expect(r.rec.some((e) => e.subtype === 'compact_boundary')).toBe(true);
  });

  it('turno que falha no meio de uma compactacao nao a da por feita', () => {
    const r = run();
    r.item('started', { type: 'contextCompaction', id: 'k' });
    r.tr.endTurn('sem conta');
    expect(r.out.some((e) => e.compact_error === 'sem conta')).toBe(true);
    expect(r.out.some((e) => e.compact_result === 'success')).toBe(false);
  });

  it('o card do subagente fica aberto ate ele terminar, e devolve o que ele disse', () => {
    const r = run();
    const start = { type: 'subAgentActivity', id: 'c1', kind: 'started', agentThreadId: 'kid', agentPath: '/root/kid', model: 'gpt-6-luna' };
    r.item('started', start);
    r.item('completed', start);
    expect(r.of('assistant')[0].message.content[0]).toMatchObject({ id: 'c1', name: 'Task', input: { description: '/root/kid' } });
    expect(r.of('user')).toHaveLength(0);
    r.tr.subagentMessage('c1', 'resposta do filho');
    r.item('completed', { type: 'subAgentActivity', id: 'x', kind: 'completed', agentThreadId: 'kid', agentPath: '/root/kid' });
    expect(r.of('user')[0].message.content[0]).toMatchObject({ tool_use_id: 'c1', content: 'resposta do filho' });
    expect(r.of('result')).toHaveLength(0);
  });

  it('nenhum card fica girando depois do turno', () => {
    const r = run();
    r.item('started', { type: 'commandExecution', id: 'c1', command: 'x', status: 'inProgress' });
    r.tr.endTurn();
    expect(r.of('user')[0].message.content[0].tool_use_id).toBe('c1');
  });
});

describe('Codex: limites da conta', () => {
  it('separa a janela de 5h da semanal pela duracao', () => {
    const evs = rateLimitEvents({
      limitId: 'codex',
      primary: { usedPercent: 34, windowDurationMins: 300, resetsAt: 1 },
      secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 2 },
    }) as Ev[];
    expect(evs.map((e) => [e.rate_limit_info.rateLimitType, e.rate_limit_info.utilization, e.rate_limit_info.status])).toEqual([
      ['five_hour', 0.34, 'allowed'],
      ['seven_day', 1, 'rejected'],
    ]);
    expect(rateLimitEvents({ limitId: 'outro', primary: { usedPercent: 5 } })).toEqual([]);
  });
});
