// Regression: session continuity vs. context duplication.
// The CLI creates a NEW .jsonl whenever it starts WITHOUT --resume. So, after a stop()
// (model/effort/permission change) the respawn must resume the SAME session.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { CliOptions } from '../src/cli/CliProcessManager';

// Each mocked CLI instance records the options it was created with (in particular
// resumeSessionId) and exposes the handlers so we can simulate the `init`/`exit` event.
// vi.hoisted: the vi.mock factory is hoisted above the module definitions.
const { spawns, MockCli } = vi.hoisted(() => {
  const spawns: any[] = [];
  class MockCli {
    handlers = new Map<string, ((...a: any[]) => void)[]>();
    sent: string[] = [];
    started = false;
    constructor(public opts: CliOptions) {
      spawns.push(this);
    }
    on(ev: string, cb: (...a: any[]) => void) {
      const arr = this.handlers.get(ev) ?? [];
      arr.push(cb);
      this.handlers.set(ev, arr);
      return this;
    }
    start() {
      this.started = true;
    }
    sendUserMessage(text: string) {
      this.sent.push(text);
    }
    setResumeId(id: string) {
      if (id) this.opts.resumeSessionId = id;
    }
    interrupt() {}
    stop() {}
    emit(ev: string, ...a: any[]) {
      for (const cb of this.handlers.get(ev) ?? []) cb(...a);
    }
    /** Simulates the `system/init` the CLI emits with the resolved session_id. */
    fireInit(sessionId: string) {
      this.emit('event', { type: 'system', subtype: 'init', session_id: sessionId, slash_commands: [] });
    }
  }
  return { spawns, MockCli };
});

vi.mock('../src/cli/CliProcessManager', () => ({ CliProcessManager: MockCli }));
// No disk side effects in the test (keeps the other exports real).
vi.mock('../src/stats/StatsStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/stats/StatsStore')>()),
  loadStats: () => undefined,
  saveStats: () => {},
}));

import { Session, type SessionHooks } from '../src/session/Session';

function makeSession(): Session {
  const hooks: SessionHooks = {
    emit: () => {},
    onBusy: () => {},
    onResult: () => {},
    onInteraction: () => {},
    onInit: () => {},
    onAuthRequired: () => {},
    fileText: () => undefined,
    claudePath: () => 'claude',
    cwd: () => '/tmp/proj',
    settings: () => ({ model: 'default', effort: 'default', permission: 'default', allowAgents: true }),
    askLanguage: () => 'en',
    extraSystemPrompt: () => extraPrompt,
    quietPrompt: () => quietPrompt,
  };
  return new Session(hooks);
}

// Texto de system prompt devolvido pelo hook (as settings, no host real).
let extraPrompt: string | undefined;
// Diretiva quiet devolvida pelo hook (campo próprio nas settings).
let quietPrompt: string | undefined;

describe('Session — continuidade de contexto (anti-duplicação)', () => {
  beforeEach(() => {
    spawns.length = 0;
  });

  it('respawn após troca de modelo retoma a MESMA sessão (não duplica)', () => {
    const s = makeSession();
    s.send('primeiro prompt');
    expect(spawns).toHaveLength(1);
    expect(spawns[0].opts.resumeSessionId).toBeUndefined(); // first spawn: new session

    spawns[0].fireInit('sess-A'); // CLI revela o id

    s.setModel('claude-opus-4-8'); // stop() descarta o CLI
    s.send('segundo prompt'); // respawn

    expect(spawns).toHaveLength(2);
    expect(spawns[1].opts.resumeSessionId).toBe('sess-A'); // CONTINUA sess-A
  });

  it('clearConversation começa uma sessão realmente nova (sem --resume)', () => {
    const s = makeSession();
    s.send('prompt');
    spawns[0].fireInit('sess-A');

    s.clearConversation();
    s.send('nova conversa');

    expect(spawns[1].opts.resumeSessionId).toBeUndefined(); // doesn't resume the old one
  });
});

describe('Session — texto extra no system prompt', () => {
  beforeEach(() => {
    spawns.length = 0;
    extraPrompt = undefined;
    quietPrompt = undefined;
  });

  it('não passa nada quando está desligado', () => {
    const s = makeSession();
    s.send('p');
    expect(spawns[0].opts.extraSystemPrompt).toBeUndefined();
  });

  // Vale em TODO spawn: se saísse no respawn, a diretiva sumiria no meio da conversa.
  it('acompanha o respawn da MESMA sessão', () => {
    extraPrompt = 'DIRETIVA DE SHELL';
    const s = makeSession();
    s.send('p');
    spawns[0].fireInit('sess-A');
    expect(spawns[0].opts.extraSystemPrompt).toBe('DIRETIVA DE SHELL');

    s.setModel('claude-opus-4-8'); // respawn
    s.send('p2');
    expect(spawns[1].opts.extraSystemPrompt).toBe('DIRETIVA DE SHELL');
    expect(spawns[1].opts.resumeSessionId).toBe('sess-A');
  });

  // O campo quiet é independente do texto do usuário: vazio não injeta, preenchido
  // acompanha todo spawn (senão a regra sumiria no meio da conversa, como a de shell).
  it('quiet vazio não passa nada; preenchido acompanha o respawn', () => {
    const s1 = makeSession();
    s1.send('p');
    expect(spawns[0].opts.quietPrompt).toBeUndefined();

    quietPrompt = 'SEM NARRAÇÃO';
    const s2 = makeSession();
    s2.send('p');
    spawns[1].fireInit('sess-B');
    expect(spawns[1].opts.quietPrompt).toBe('SEM NARRAÇÃO');

    s2.setModel('claude-opus-4-8'); // respawn
    s2.send('p2');
    expect(spawns[2].opts.quietPrompt).toBe('SEM NARRAÇÃO');
  });
});

describe('Session — overrides de skills', () => {
  beforeEach(() => {
    spawns.length = 0;
  });

  it('override chega ao CLI no respawn, na MESMA sessão', () => {
    const s = makeSession();
    s.send('primeiro prompt');
    spawns[0].fireInit('sess-A');
    expect(spawns[0].opts.skillOverrides).toEqual({}); // sem override: nada para o CLI

    s.setSkillOverride('dataviz', 'off'); // stop() descarta o CLI
    s.send('segundo prompt'); // respawn

    expect(spawns[1].opts.skillOverrides).toEqual({ dataviz: 'off' });
    // O contexto (inclusive skill já carregada) segue: o override não é um /clear.
    expect(spawns[1].opts.resumeSessionId).toBe('sess-A');
  });

  it('voltar para "on" remove o override em vez de mandar o default', () => {
    const s = makeSession();
    s.send('p');
    s.setSkillOverride('dataviz', 'name-only');
    s.send('p2');
    expect(spawns[1].opts.skillOverrides).toEqual({ dataviz: 'name-only' });

    s.setSkillOverride('dataviz', 'on');
    s.send('p3');
    expect(spawns[2].opts.skillOverrides).toEqual({});
  });

  // /nome de skill conhecida = acionamento pelo usuário. O stream não emite nada nesse
  // caminho (medido no CLI 2.1.217); quem sabe é o Cockpit, que enviou o comando.
  it('/nome de skill conhecida marca como carregada, sem inventar tokens', () => {
    const s = makeSession();
    s.send('primeiro prompt');
    spawns[0].handlers.get('event')![0]({
      type: 'system',
      subtype: 'init',
      session_id: 'sess-A',
      slash_commands: ['caveman', 'clear'],
      skills: ['caveman'],
    });

    s.send('/caveman full');
    const sk = s.snapshot().skills!.find((x) => x.name === 'caveman')!;
    expect(sk.active).toBe(true);
    expect(sk.invokedBy).toBe('user');
    expect(sk.activeTokens).toBeUndefined();

    // Slash que NÃO é skill não marca nada.
    s.send('/clear');
    expect(s.snapshot().skills!.some((x) => x.name === 'clear')).toBe(false);
  });

  // O init só chega DEPOIS da primeira mensagem: numa aba nova ainda não sabemos quais
  // nomes são skills. O /nome fica pendente e é confirmado quando a lista chega.
  it('/nome enviado ANTES do init é resolvido quando o init chega', () => {
    const s = makeSession();
    s.send('/caveman full'); // primeira mensagem da aba: lista ainda desconhecida
    expect(s.snapshot().skills).toBeUndefined();

    spawns[0].handlers.get('event')![0]({
      type: 'system',
      subtype: 'init',
      session_id: 'sess-A',
      slash_commands: ['caveman'],
      skills: ['caveman'],
    });

    const sk = s.snapshot().skills!.find((x) => x.name === 'caveman')!;
    expect(sk.active).toBe(true);
    expect(sk.invokedBy).toBe('user');
  });

  it('/nome pendente que não era skill é descartado', () => {
    const s = makeSession();
    s.send('/naoehskill');
    spawns[0].handlers.get('event')![0]({
      type: 'system',
      subtype: 'init',
      session_id: 'sess-A',
      slash_commands: ['naoehskill'],
      skills: ['caveman'],
    });
    expect(s.snapshot().skills).toBeUndefined();
  });
});

// Sequência REAL capturada com os argumentos que o Cockpit usa (--include-partial-messages
// + --permission-prompt-tool stdio), acionando uma skill de projeto.
describe('Session — carga de skill ponta a ponta (eventos reais)', () => {
  beforeEach(() => {
    spawns.length = 0;
    extraPrompt = undefined;
    quietPrompt = undefined;
  });

  it('marca loaded a partir do stream que o CLI realmente emite', () => {
    const s = makeSession();
    s.send('aciona a skill');
    const fire = (ev: unknown) => spawns[0].handlers.get('event')![0](ev);
    fire({ type: 'system', subtype: 'init', session_id: 'sess-A', slash_commands: [], skills: ['tootega-convencoes'] });
    fire({
      type: 'stream_event',
      event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'Skill' } },
    });
    fire({
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'Skill', input: { skill: 'tootega-convencoes' } }],
      },
    });
    fire({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Launching skill: tootega-convencoes' }] },
    });
    fire({
      type: 'user',
      message: { content: [{ type: 'text', text: 'Base directory for this skill: C:\\x\n\n' + 'y'.repeat(800) }] },
    });

    const sk = s.snapshot().skills!.find((x) => x.name === 'tootega-convencoes')!;
    expect(sk.active).toBe(true);
    expect(sk.invokedBy).toBe('model');
    expect(sk.activeTokens).toBeGreaterThan(150);
  });
});

describe('Session — saída de comando em segundo plano (terminal)', () => {
  beforeEach(() => {
    spawns.length = 0;
  });

  it('abre, escreve cada byte uma vez e fecha com o código de saída', async () => {
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bgsess-'));
    const file = path.join(dir, 't1.output');
    fs.writeFileSync(file, 'linha 1\n');
    const log: string[] = [];
    const s = new Session({
      emit: () => {},
      onBusy: () => {},
      onResult: () => {},
      onInteraction: () => {},
      onInit: () => {},
      onAuthRequired: () => {},
      fileText: () => undefined,
      claudePath: () => 'claude',
      cwd: () => dir,
      settings: () => ({ model: 'default', effort: 'default', permission: 'default', allowAgents: true }),
      askLanguage: () => 'en',
      extraSystemPrompt: () => undefined,
      quietPrompt: () => undefined,
      bgOutput: {
        begin: (id, info) => log.push(`begin ${id} ${info.tool} ${info.label} $ ${info.command}`),
        write: (_id, chunk) => log.push(`write ${chunk}`),
        end: (id, v) => log.push(`end ${id} ${v.status} ${v.exitCode}`),
      },
    });
    s.send('go');
    const cli = spawns[0];
    cli.emit('event', { type: 'assistant', message: { id: 'm1', content: [
      { type: 'tool_use', id: 'tu1', name: 'PowerShell', input: { command: 'npm run build', run_in_background: true } },
    ] } });
    cli.emit('event', { type: 'system', subtype: 'task_started', task_id: 't1', tool_use_id: 'tu1', description: 'build' });
    cli.emit('event', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1',
      content: `Command running in background with ID: t1. Output is being written to: ${file}. You will be notified.` }] } });
    await new Promise((r) => setTimeout(r, 50));
    fs.appendFileSync(file, 'linha 2\n');
    cli.emit('event', { type: 'system', subtype: 'task_updated', task_id: 't1', patch: { status: 'failed' } });
    cli.emit('event', { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'failed', output_file: file,
      summary: 'Background command "build" failed with exit code 3' });
    await new Promise((r) => setTimeout(r, 100));
    expect(log[0]).toBe('begin t1 PowerShell build $ npm run build');
    expect(log.filter((l) => l.startsWith('write')).map((l) => l.slice(6)).join('')).toBe('linha 1\nlinha 2\n');
    expect(log.filter((l) => l.startsWith('end'))).toEqual(['end t1 failed 3']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('Session — motor por aba', () => {
  beforeEach(() => {
    spawns.length = 0;
  });

  function engineSession(over: Partial<SessionHooks> = {}): Session {
    return new Session({
      emit: () => {}, onBusy: () => {}, onResult: () => {}, onInteraction: () => {}, onInit: () => {},
      onAuthRequired: () => {}, fileText: () => undefined, claudePath: (e) => e ?? 'claude', cwd: () => '/tmp/proj',
      settings: () => ({ model: 'opus', effort: 'max', permission: 'default', allowAgents: false, bridged: { codex: { model: 'gpt-5.5', effort: 'low' }, antigravity: { model: 'gemini-4-neon' } } }),
      askLanguage: () => 'en', extraSystemPrompt: () => undefined, quietPrompt: () => undefined,
      bridge: (engine: string) => ({ bridgePath: 'B', transcriptDir: `T-${engine}` }),
      ...over,
    });
  }

  it('duas abas, dois agentes, cada um com os seus padroes', () => {
    const a = engineSession();
    const b = engineSession();
    b.setEngine('codex');
    a.send('x');
    b.send('y');
    expect(spawns[0].opts).toMatchObject({ engine: 'claude', claudePath: 'claude', model: 'opus', effort: 'max' });
    expect(spawns[0].opts.bridgePath).toBeUndefined();
    expect(spawns[1].opts).toMatchObject({ engine: 'codex', claudePath: 'codex', model: 'gpt-5.5', effort: 'low', bridgePath: 'B', transcriptDir: 'T-codex' });
  });

  it('every bridged agent gets its own bridge folder and defaults', () => {
    const a = engineSession();
    const b = engineSession();
    a.setEngine('antigravity');
    b.setEngine('copilot');
    a.send('x');
    b.send('y');
    expect(spawns[0].opts).toMatchObject({ engine: 'antigravity', claudePath: 'antigravity', model: 'gemini-4-neon', transcriptDir: 'T-antigravity' });
    expect(spawns[0].opts.effort).toBeUndefined();
    // No default configured for it: the agent's own model and effort.
    expect(spawns[1].opts).toMatchObject({ engine: 'copilot', transcriptDir: 'T-copilot' });
    expect(spawns[1].opts.model).toBeUndefined();
  });

  it('trocar de motor nao leva id de conversa nem modelo do outro', () => {
    const s = engineSession();
    s.setModel('claude-opus-5-5');
    s.send('x');
    spawns[0].fireInit('sess-claude');
    s.setEngine('codex');
    s.send('y');
    expect(spawns[1].opts.resumeSessionId).toBeUndefined();
    expect(spawns[1].opts.model).toBe('gpt-5.5');
  });

  it('subagentes seguem a configuracao, desligados por padrao', () => {
    const s = engineSession();
    s.send('x');
    expect(spawns[0].opts.disallowedTools).toEqual(['Task', 'Workflow']);
  });

  it('falha de login do Codex e o erro do turno, nunca o aviso de login do Claude', () => {
    let auth = 0;
    const errors: (string | undefined)[] = [];
    const s = engineSession({ onAuthRequired: () => auth++, onTurnError: (i) => errors.push(i.text) });
    s.setEngine('codex');
    s.send('x');
    spawns[0].emit('stderr', 'Please sign in again. 401 Unauthorized');
    spawns[0].emit('event', { type: 'result', subtype: 'error', is_error: true, result: 'Codex is not signed in' });
    expect(auth).toBe(0);
    expect(errors).toEqual(['Codex is not signed in']);
  });

  it('a janela de contexto que a ponte informa depois do init vale no medidor', () => {
    const s = engineSession();
    s.setEngine('codex');
    s.send('x');
    spawns[0].emit('event', { type: 'system', subtype: 'context_window', context_window: 258400 });
    expect(s.snapshot().contextLimit).toBe(258400);
  });
});
